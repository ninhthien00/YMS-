/* ==========================================================================
   YMS Music Player — Static Client Configuration
   Pure client-side configuration for Web & Capacitor 9.1.0 Android APK.
   Zero Client Secrets or private server credentials are stored here.
   ========================================================================== */
(function (root) {
  'use strict';

  var YMS_CONFIG = {
    appName: 'YMS Music Player',
    appId: 'com.yms.music',
    version: '1.0.0',
    capacitorTarget: '9.1.0',
    swPath: './yms-auth-sw.js',
    assets: {
      logo: './assets/icons/yms-logo.svg',
      defaultCover: './assets/images/default-cover.svg',
      manifest: './assets/manifest.webmanifest'
    },
    oauth: {
      // Public Web OAuth 2.0 Client ID (preserved from YMS configuration; no secret used)
      webClientId: '620446174502-ff8rf66n514sbf3fl4fqna17u3pouie8.apps.googleusercontent.com',
      // Public Android OAuth 2.0 Client ID (Package: com.yms.music)
      androidClientId: '620446174502-20bq7jgu5rh1r1354o76kmgleugp7fqh.apps.googleusercontent.com',
      androidRedirectUri: 'com.googleusercontent.apps.620446174502-20bq7jgu5rh1r1354o76kmgleugp7fqh:/oauth2redirect',
      scopes: [
        'https://www.googleapis.com/auth/youtube',
        'https://www.googleapis.com/auth/userinfo.profile',
        'https://www.googleapis.com/auth/userinfo.email'
      ]
    },
    youtube: {
      // Public browser YouTube Data API v3 key (scoped browser key)
      publicApiKey: 'AIzaSyCcDNgtOpF_j85bEIq58aaVM7HvFOtGhGM',
      searchPageSize: 15,
      libraryPageSize: 20
    },
    storage: {
      libraryDbName: 'yms_library_db',
      libraryDbVersion: 2,
      authDbName: 'yms_auth_sw_db',
      libraryPageSize: 120,
      playlistPageSize: 60,
      maxRamCoverEntries: 160
    }
  };

  if (root && typeof root === 'object') {
    root.YMS_CONFIG = Object.freeze ? Object.freeze(YMS_CONFIG) : YMS_CONFIG;
  }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
