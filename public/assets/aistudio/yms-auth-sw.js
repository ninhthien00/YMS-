/* ==========================================================================
   YMS Dedicated Authentication & Session Persistence Service Worker
   - Persists non-sensitive Google Identity & YouTube Authorization metadata
     in IndexedDB ('yms_auth_sw_db') across APK closes, force-stops & reboots.
   - Seals short-lived OAuth2 Access Tokens in IndexedDB using a non-extractable
     WebCrypto AES-GCM-256 CryptoKey (never stored in localStorage/sessionStorage
     or HTML/JS; never stores Client Secrets or Refresh Tokens).
   - Validates restored tokens directly against Google UserInfo & YouTube API v3
     so expired or externally revoked permissions are reliably detected.
   ========================================================================== */

const SW_VERSION = 'yms-auth-sw-v1';
const DB_NAME = 'yms_auth_sw_db';
const DB_VERSION = 1;
const STORE_KEYS = 'crypto_keys';
const STORE_AUTH = 'auth_session';
const KEY_ID = 'session_seal_v1';
const AUTH_RECORD_ID = 'active';
const PENDING_OAUTH_RECORD_ID = 'pending_oauth';
const VALIDATION_FRESH_MS = 3 * 60 * 1000;
const EXPIRY_SKEW_MS = 45 * 1000;

let memAccessToken = null;
let memTokenExpiresAt = 0;
let memIdentity = null;       // { sub, email, name, picture, verifiedAt, source }
let memYoutubeAuth = null;    // { authorized, grantedScopes, tokenIssuedAt, tokenExpiresAt, lastValidatedAt, requiresReauth, reauthReason }
let memExplicitlySignedOut = false;
let memHydrated = false;
let dbPromise = null;
let sealKeyPromise = null;

function openAuthDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_KEYS)) {
          db.createObjectStore(STORE_KEYS, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(STORE_AUTH)) {
          db.createObjectStore(STORE_AUTH, { keyPath: 'id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('IDB open failed'));
    } catch (err) {
      reject(err);
    }
  });
  return dbPromise;
}

function idbGet(storeName, id) {
  return openAuthDb().then((db) => new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly');
    const req = tx.objectStore(storeName).get(id);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  }));
}

function idbPut(storeName, value) {
  return openAuthDb().then((db) => new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    const req = tx.objectStore(storeName).put(value);
    req.onsuccess = () => resolve(true);
    req.onerror = () => reject(req.error);
  }));
}

function idbDelete(storeName, id) {
  return openAuthDb().then((db) => new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    const req = tx.objectStore(storeName).delete(id);
    req.onsuccess = () => resolve(true);
    req.onerror = () => reject(req.error);
  }));
}

async function getOrCreateSealKey() {
  if (typeof crypto === 'undefined' || !crypto.subtle) return null;
  if (sealKeyPromise) return sealKeyPromise;
  sealKeyPromise = (async () => {
    try {
      const existing = await idbGet(STORE_KEYS, KEY_ID);
      if (existing && existing.key) return existing.key;
      const key = await crypto.subtle.generateKey(
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt']
      );
      await idbPut(STORE_KEYS, { id: KEY_ID, key, createdAt: Date.now() });
      return key;
    } catch (err) {
      sealKeyPromise = null;
      return null;
    }
  })();
  return sealKeyPromise;
}

async function sealToken(token, expiresAt) {
  if (!token || !expiresAt || Date.now() >= (expiresAt - EXPIRY_SKEW_MS)) return null;
  const key = await getOrCreateSealKey();
  if (!key) return null;
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encoded = new TextEncoder().encode(String(token));
  const cipherBuf = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoded);
  return {
    iv: Array.from(iv),
    cipher: Array.from(new Uint8Array(cipherBuf)),
    expiresAt: Number(expiresAt),
    sealedAt: Date.now()
  };
}

async function unsealToken(sealed) {
  if (!sealed || !Array.isArray(sealed.iv) || !Array.isArray(sealed.cipher)) return null;
  if (!sealed.expiresAt || Date.now() >= (Number(sealed.expiresAt) - EXPIRY_SKEW_MS)) return null;
  const key = await getOrCreateSealKey();
  if (!key) return null;
  try {
    const iv = new Uint8Array(sealed.iv);
    const cipher = new Uint8Array(sealed.cipher);
    const plainBuf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, cipher);
    const tok = new TextDecoder().decode(plainBuf);
    return tok && tok.trim() ? tok.trim() : null;
  } catch (err) {
    return null;
  }
}

function hasYouTubeScope(scopesStr) {
  const s = String(scopesStr || '').toLowerCase();
  return s.includes('https://www.googleapis.com/auth/youtube');
}

function isTokenFreshInRam() {
  return !!(memAccessToken && memTokenExpiresAt > 0 && Date.now() < (memTokenExpiresAt - EXPIRY_SKEW_MS));
}

function buildPublicSnapshot(isOnline = true) {
  const hasIdentity = !!(memIdentity && (memIdentity.sub || memIdentity.email));
  const tokenValid = !memExplicitlySignedOut && isTokenFreshInRam();
  const ytAuthorized = !!(memYoutubeAuth && memYoutubeAuth.authorized && !memYoutubeAuth.requiresReauth);

  let status = 'disconnected';
  let syncMessage = 'Chưa kết nối';

  if (memExplicitlySignedOut || (!hasIdentity && !tokenValid)) {
    status = 'disconnected';
    syncMessage = 'Chưa kết nối';
  } else if (tokenValid && ytAuthorized) {
    status = isOnline ? 'connected' : 'offline_hold';
    syncMessage = isOnline
      ? 'Đã kết nối ổn định • Service Worker'
      : 'Đang ngoại tuyến — giữ phiên đăng nhập';
  } else if (!isOnline && hasIdentity) {
    status = 'offline_hold';
    syncMessage = 'Đang ngoại tuyến — giữ tài khoản Google';
  } else if (memYoutubeAuth && memYoutubeAuth.requiresReauth) {
    status = 'reauth_required';
    syncMessage = memYoutubeAuth.reauthReason || 'Phiên Google cần xác thực lại';
  } else if (hasIdentity) {
    status = 'reauth_required';
    syncMessage = 'Access Token đã hết hạn — chạm Kết nối lại để làm mới';
  }

  return {
    swVersion: SW_VERSION,
    persistenceMode: 'service-worker',
    explicitlySignedOut: !!memExplicitlySignedOut,
    status,
    syncMessage,
    hasToken: tokenValid,
    accessToken: tokenValid ? memAccessToken : null,
    expiresAtMs: tokenValid ? memTokenExpiresAt : 0,
    hasIdentity,
    hasPersistentSession: !memExplicitlySignedOut && (hasIdentity || tokenValid),
    identity: memIdentity ? { ...memIdentity } : null,
    youtubeAuth: memYoutubeAuth ? { ...memYoutubeAuth } : null,
    grantedScopes: (memYoutubeAuth && memYoutubeAuth.grantedScopes) || '',
    userEmail: (memIdentity && memIdentity.email) || '',
    userName: (memIdentity && memIdentity.name) || '',
    userPicture: (memIdentity && memIdentity.picture) || '',
    userSub: (memIdentity && memIdentity.sub) || '',
    reauthReason: (memYoutubeAuth && memYoutubeAuth.reauthReason) || ''
  };
}

async function persistSessionRecord(sealedTokenOverride = undefined) {
  let sealedToken = sealedTokenOverride;
  if (sealedToken === undefined) {
    sealedToken = isTokenFreshInRam() ? await sealToken(memAccessToken, memTokenExpiresAt) : null;
  }
  await idbPut(STORE_AUTH, {
    id: AUTH_RECORD_ID,
    version: 2,
    explicitlySignedOut: !!memExplicitlySignedOut,
    identity: memIdentity ? { ...memIdentity } : null,
    youtubeAuth: memYoutubeAuth ? { ...memYoutubeAuth } : null,
    sealedToken: memExplicitlySignedOut ? null : sealedToken,
    updatedAt: Date.now()
  });
}

async function hydrateFromIDB(force = false) {
  if (memHydrated && !force) return;
  try {
    const rec = await idbGet(STORE_AUTH, AUTH_RECORD_ID);
    if (!rec) {
      memAccessToken = null;
      memTokenExpiresAt = 0;
      memIdentity = null;
      memYoutubeAuth = null;
      memExplicitlySignedOut = false;
      memHydrated = true;
      return;
    }

    memExplicitlySignedOut = !!rec.explicitlySignedOut;
    memIdentity = rec.identity ? { ...rec.identity } : null;
    memYoutubeAuth = rec.youtubeAuth ? { ...rec.youtubeAuth } : null;

    if (memExplicitlySignedOut) {
      memAccessToken = null;
      memTokenExpiresAt = 0;
      memHydrated = true;
      return;
    }

    // If RAM already holds an unexpired token, keep it; otherwise decrypt sealed token if unexpired
    if (!isTokenFreshInRam() && rec.sealedToken) {
      const restoredToken = await unsealToken(rec.sealedToken);
      if (restoredToken) {
        memAccessToken = restoredToken;
        memTokenExpiresAt = Number(rec.sealedToken.expiresAt || 0);
      } else {
        memAccessToken = null;
        memTokenExpiresAt = 0;
        if (memYoutubeAuth) {
          memYoutubeAuth.authorized = false;
          memYoutubeAuth.requiresReauth = !!memIdentity;
          if (!memYoutubeAuth.reauthReason && memIdentity) {
            memYoutubeAuth.reauthReason = 'Access Token đã hết hạn sau khi đóng ứng dụng — chạm để làm mới.';
          }
          await persistSessionRecord(null);
        }
      }
    } else if (!isTokenFreshInRam()) {
      memAccessToken = null;
      memTokenExpiresAt = 0;
    }

    memHydrated = true;
  } catch (err) {
    memHydrated = true;
  }
}

async function broadcastState(isOnline = true, excludeClientId = null) {
  if (!self.clients || typeof self.clients.matchAll !== 'function') return;
  const snapshot = buildPublicSnapshot(isOnline);
  const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  for (const client of clients) {
    if (excludeClientId && client.id === excludeClientId) continue;
    try {
      client.postMessage({ type: 'YMS_AUTH_STATE_CHANGED', snapshot });
    } catch (e) {}
  }
}

async function verifyGoogleTokenLive(token) {
  const headers = { Authorization: `Bearer ${token}` };
  const userInfoRes = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
    method: 'GET',
    headers,
    cache: 'no-store'
  });

  if (userInfoRes.status === 401 || userInfoRes.status === 403) {
    return { valid: false, revoked: true, reason: 'Phiên đăng nhập Google đã hết hạn hoặc bị thu hồi quyền.' };
  }
  if (!userInfoRes.ok) {
    return { valid: true, softError: true };
  }

  let userInfo = null;
  try { userInfo = await userInfoRes.json(); } catch (e) {}

  // Check YouTube Data API v3 authorization separately from Google Identity
  const ytRes = await fetch('https://www.googleapis.com/youtube/v3/channels?part=id&mine=true', {
    method: 'GET',
    headers,
    cache: 'no-store'
  });

  if (ytRes.status === 401) {
    return { valid: false, revoked: true, reason: 'Access Token YouTube không hợp lệ hoặc đã bị thu hồi.' };
  }

  if (ytRes.status === 403) {
    let errData = {};
    try { errData = await ytRes.json(); } catch (e) {}
    const reasons = Array.isArray(errData?.error?.errors)
      ? errData.error.errors.map((e) => String(e.reason || ''))
      : [];
    if (reasons.includes('insufficientPermissions')) {
      return {
        valid: false,
        revoked: true,
        identityOnly: true,
        userInfo,
        reason: 'Tài khoản Google hợp lệ nhưng chưa cấp hoặc đã thu hồi quyền YouTube.'
      };
    }
    // Quota/rate limit still proves OAuth authorization itself succeeded
  }

  return {
    valid: true,
    revoked: false,
    userInfo
  };
}

async function handleSwMessage(type, payload = {}, clientId = null) {
  const isOnline = payload.isOnline !== false;
  await hydrateFromIDB(false);

  switch (type) {
    case 'YMS_AUTH_INIT': {
      // Drop expired token cleanly while preserving Google Identity for recovery/re-auth
      if (!memExplicitlySignedOut && memAccessToken && !isTokenFreshInRam()) {
        memAccessToken = null;
        memTokenExpiresAt = 0;
        if (memYoutubeAuth) {
          memYoutubeAuth.authorized = false;
          memYoutubeAuth.requiresReauth = !!memIdentity;
          memYoutubeAuth.reauthReason = 'Access Token đã hết hạn — cần làm mới.';
        }
        await persistSessionRecord(null);
      }
      return { ok: true, snapshot: buildPublicSnapshot(isOnline) };
    }

    case 'YMS_AUTH_SAVE_SESSION': {
      const tok = payload.accessToken ? String(payload.accessToken).trim() : '';
      const expiresInSec = Math.max(60, Number(payload.expiresInSec || 3600));
      const expiresAtMs = Number(payload.expiresAtMs || 0) > Date.now()
        ? Number(payload.expiresAtMs)
        : (Date.now() + expiresInSec * 1000);
      const scopes = String(payload.grantedScopes || '');

      memExplicitlySignedOut = false;
      if (tok) {
        memAccessToken = tok;
        memTokenExpiresAt = expiresAtMs;
      }

      if (payload.identity && typeof payload.identity === 'object') {
        memIdentity = {
          sub: String(payload.identity.sub || (memIdentity && memIdentity.sub) || ''),
          email: String(payload.identity.email || (memIdentity && memIdentity.email) || ''),
          name: String(payload.identity.name || (memIdentity && memIdentity.name) || ''),
          picture: String(payload.identity.picture || (memIdentity && memIdentity.picture) || ''),
          verifiedAt: Number(payload.identity.verifiedAt || Date.now()),
          source: String(payload.identity.source || 'oauth2')
        };
      }

      const ytOk = hasYouTubeScope(scopes) && !!memAccessToken;
      memYoutubeAuth = {
        authorized: ytOk,
        grantedScopes: scopes,
        tokenIssuedAt: Date.now(),
        tokenExpiresAt: memTokenExpiresAt,
        lastValidatedAt: Number(payload.validatedAt || Date.now()),
        requiresReauth: !ytOk,
        reauthReason: ytOk ? '' : 'Chưa được cấp đủ quyền YouTube Data API.'
      };

      await persistSessionRecord();
      await broadcastState(isOnline, clientId);
      return { ok: true, snapshot: buildPublicSnapshot(isOnline) };
    }

    case 'YMS_AUTH_UPDATE_IDENTITY': {
      if (memExplicitlySignedOut) {
        return { ok: false, snapshot: buildPublicSnapshot(isOnline) };
      }
      const inc = payload.identity || {};
      memIdentity = {
        sub: String(inc.sub || (memIdentity && memIdentity.sub) || ''),
        email: String(inc.email || (memIdentity && memIdentity.email) || ''),
        name: String(inc.name || (memIdentity && memIdentity.name) || ''),
        picture: String(inc.picture || (memIdentity && memIdentity.picture) || ''),
        verifiedAt: Number(inc.verifiedAt || Date.now()),
        source: String(inc.source || (memIdentity && memIdentity.source) || 'gsi_id')
      };
      await persistSessionRecord();
      await broadcastState(isOnline, clientId);
      return { ok: true, snapshot: buildPublicSnapshot(isOnline) };
    }

    case 'YMS_AUTH_VALIDATE_SESSION': {
      if (memExplicitlySignedOut) {
        return { ok: true, valid: false, signedOut: true, snapshot: buildPublicSnapshot(isOnline) };
      }
      if (!memIdentity && !memAccessToken) {
        return { ok: true, valid: false, snapshot: buildPublicSnapshot(isOnline) };
      }
      if (!isOnline) {
        return { ok: true, valid: false, offline: true, snapshot: buildPublicSnapshot(false) };
      }

      if (!isTokenFreshInRam()) {
        memAccessToken = null;
        memTokenExpiresAt = 0;
        if (memYoutubeAuth) {
          memYoutubeAuth.authorized = false;
          memYoutubeAuth.requiresReauth = true;
          memYoutubeAuth.reauthReason = 'Access Token đã hết hạn — chạm để làm mới.';
        } else {
          memYoutubeAuth = {
            authorized: false,
            grantedScopes: '',
            tokenIssuedAt: 0,
            tokenExpiresAt: 0,
            lastValidatedAt: 0,
            requiresReauth: true,
            reauthReason: 'Access Token đã hết hạn — chạm để làm mới.'
          };
        }
        await persistSessionRecord(null);
        await broadcastState(true, clientId);
        return { ok: true, valid: false, expired: true, snapshot: buildPublicSnapshot(true) };
      }

      const lastVal = Number((memYoutubeAuth && memYoutubeAuth.lastValidatedAt) || 0);
      const shouldVerifyLive = !!payload.forceNetworkCheck || (Date.now() - lastVal) > VALIDATION_FRESH_MS;
      if (shouldVerifyLive) {
        try {
          const check = await verifyGoogleTokenLive(memAccessToken);
          if (!check.valid && check.revoked) {
            memAccessToken = null;
            memTokenExpiresAt = 0;
            if (check.userInfo && check.identityOnly) {
              memIdentity = {
                sub: String(check.userInfo.sub || (memIdentity && memIdentity.sub) || ''),
                email: String(check.userInfo.email || (memIdentity && memIdentity.email) || ''),
                name: String(check.userInfo.name || (memIdentity && memIdentity.name) || ''),
                picture: String(check.userInfo.picture || (memIdentity && memIdentity.picture) || ''),
                verifiedAt: Date.now(),
                source: 'userinfo'
              };
            }
            memYoutubeAuth = {
              authorized: false,
              grantedScopes: '',
              tokenIssuedAt: 0,
              tokenExpiresAt: 0,
              lastValidatedAt: Date.now(),
              requiresReauth: true,
              reauthReason: check.reason || 'Quyền truy cập Google đã bị thu hồi.'
            };
            await persistSessionRecord(null);
            await broadcastState(true, clientId);
            return { ok: true, valid: false, revoked: true, snapshot: buildPublicSnapshot(true) };
          }

          if (check.userInfo) {
            memIdentity = {
              sub: String(check.userInfo.sub || (memIdentity && memIdentity.sub) || ''),
              email: String(check.userInfo.email || (memIdentity && memIdentity.email) || ''),
              name: String(check.userInfo.name || (memIdentity && memIdentity.name) || ''),
              picture: String(check.userInfo.picture || (memIdentity && memIdentity.picture) || ''),
              verifiedAt: Date.now(),
              source: 'userinfo'
            };
          }
          if (memYoutubeAuth) {
            memYoutubeAuth.authorized = true;
            memYoutubeAuth.requiresReauth = false;
            memYoutubeAuth.reauthReason = '';
            memYoutubeAuth.lastValidatedAt = Date.now();
          }
          await persistSessionRecord();
        } catch (netErr) {
          // Network fetch failure during offline/flaky transition must not wipe session
          return { ok: true, valid: false, offline: true, snapshot: buildPublicSnapshot(false) };
        }
      }

      return { ok: true, valid: true, snapshot: buildPublicSnapshot(true) };
    }

    case 'YMS_AUTH_GET_TOKEN': {
      if (memExplicitlySignedOut || !isTokenFreshInRam()) {
        return { ok: true, token: null, snapshot: buildPublicSnapshot(isOnline) };
      }
      return { ok: true, token: memAccessToken, expiresAtMs: memTokenExpiresAt, snapshot: buildPublicSnapshot(isOnline) };
    }

    case 'YMS_AUTH_MARK_EXPIRED': {
      memAccessToken = null;
      memTokenExpiresAt = 0;
      if (!memExplicitlySignedOut) {
        memYoutubeAuth = {
          ...(memYoutubeAuth || {}),
          authorized: false,
          tokenExpiresAt: 0,
          requiresReauth: true,
          reauthReason: String(payload.reason || 'Access Token đã hết hạn hoặc không hợp lệ.')
        };
        await persistSessionRecord(null);
        await broadcastState(isOnline, clientId);
      }
      return { ok: true, snapshot: buildPublicSnapshot(isOnline) };
    }

    case 'YMS_AUTH_SIGN_OUT': {
      memAccessToken = null;
      memTokenExpiresAt = 0;
      memIdentity = null;
      memYoutubeAuth = null;
      memExplicitlySignedOut = true;
      await persistSessionRecord(null);
      await idbDelete(STORE_AUTH, PENDING_OAUTH_RECORD_ID).catch(() => {});
      await broadcastState(isOnline, clientId);
      return { ok: true, snapshot: buildPublicSnapshot(isOnline) };
    }

    case 'YMS_AUTH_REVOKE': {
      const tokToRevoke = memAccessToken;
      if (tokToRevoke && isOnline) {
        try {
          await fetch('https://oauth2.googleapis.com/revoke', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: `token=${encodeURIComponent(tokToRevoke)}`
          });
        } catch (e) {}
      }
      memAccessToken = null;
      memTokenExpiresAt = 0;
      memIdentity = null;
      memYoutubeAuth = null;
      memExplicitlySignedOut = true;
      await persistSessionRecord(null);
      await idbDelete(STORE_AUTH, PENDING_OAUTH_RECORD_ID).catch(() => {});
      await broadcastState(isOnline, clientId);
      return { ok: true, snapshot: buildPublicSnapshot(isOnline) };
    }

    case 'YMS_AUTH_SAVE_PENDING_OAUTH': {
      await idbPut(STORE_AUTH, {
        id: PENDING_OAUTH_RECORD_ID,
        state: String(payload.state || ''),
        loginHint: String(payload.loginHint || ''),
        createdAt: Date.now()
      });
      return { ok: true };
    }

    case 'YMS_AUTH_CONSUME_PENDING_OAUTH': {
      const pending = await idbGet(STORE_AUTH, PENDING_OAUTH_RECORD_ID);
      await idbDelete(STORE_AUTH, PENDING_OAUTH_RECORD_ID).catch(() => {});
      return { ok: true, pending };
    }

    default:
      return { ok: false, error: 'UNKNOWN_AUTH_COMMAND' };
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    Promise.resolve().then(() => {
      if (typeof self.skipWaiting === 'function') {
        return self.skipWaiting();
      }
    })
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      await hydrateFromIDB(true);
      if (self.clients && typeof self.clients.claim === 'function') {
        await self.clients.claim();
      }
    })()
  );
});

self.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || !data.type || !String(data.type).startsWith('YMS_AUTH_')) return;
  const replyPort = event.ports && event.ports[0] ? event.ports[0] : null;
  const senderId = event.source && event.source.id ? event.source.id : null;

  const work = handleSwMessage(data.type, data.payload || {}, senderId)
    .then((res) => {
      if (replyPort) replyPort.postMessage(res);
    })
    .catch((err) => {
      if (replyPort) {
        replyPort.postMessage({ ok: false, error: (err && err.message) || 'SW_ERROR' });
      }
    });

  if (typeof event.waitUntil === 'function') {
    event.waitUntil(work);
  }
});
