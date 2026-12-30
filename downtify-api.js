/*
 * Small Downtify REST client and matching helpers.
 * Shared by the background service worker, the popup, and Node tests.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.DTYMApi = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  class ApiError extends Error {
    constructor(message, status, data, code) {
      super(message);
      this.name = 'ApiError';
      this.status = status || 0;
      this.data = data || null;
      this.code = code || detailCode(data) || '';
    }
  }

  function detailCode(data) {
    if (!data || !data.detail || typeof data.detail !== 'object') return '';
    return typeof data.detail.code === 'string' ? data.detail.code : '';
  }

  function detailMessage(data, status) {
    const detail = data && data.detail;
    if (typeof detail === 'string' && detail) return detail;
    if (detail && typeof detail === 'object') {
      if (typeof detail.message === 'string' && detail.message) return detail.message;
      if (typeof detail.code === 'string' && detail.code) return detail.code.replace(/_/g, ' ');
    }
    return 'Downtify returned an error (HTTP ' + status + ').';
  }

  function normalizeServerUrl(raw) {
    let text = String(raw == null ? '' : raw).trim();
    if (!text) throw new Error('Enter your Downtify server URL.');
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = 'https://' + text;
    let url;
    try {
      url = new URL(text);
    } catch (err) {
      throw new Error('That server URL is not valid.');
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new Error('Use an http:// or https:// server URL.');
    }
    if (!url.hostname) throw new Error('That server URL is not valid.');
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    const path = url.pathname.replace(/\/+$/, '');
    return url.origin + (path === '/' ? '' : path);
  }

  function originPattern(serverUrl) {
    const url = new URL(normalizeServerUrl(serverUrl));
    return url.protocol + '//' + url.hostname + '/*';
  }

  async function requestJson(serverUrl, token, path, options) {
    const opts = options || {};
    const method = opts.method || 'GET';
    const fetchImpl = opts.fetchImpl || fetch;
    const timeoutMs = opts.timeoutMs || 30000;
    const session = opts.session === true;
    const auth = opts.auth !== false && !session;
    let url = serverUrl + path;
    if (opts.query) {
      const params = new URLSearchParams();
      for (const key of Object.keys(opts.query)) {
        const value = opts.query[key];
        if (value !== undefined && value !== null) params.set(key, String(value));
      }
      const queryString = params.toString();
      if (queryString) url += '?' + queryString;
    }

    const headers = { Accept: 'application/json' };
    if (auth && token) headers.Authorization = 'Bearer ' + token;
    let body;
    if (opts.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(opts.body);
    }

    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(function () { controller.abort(); }, timeoutMs) : null;
    let response;
    try {
      response = await fetchImpl(url, {
        method: method,
        headers: headers,
        body: body,
        cache: 'no-store',
        credentials: session ? 'include' : 'omit',
        signal: controller ? controller.signal : undefined
      });
    } catch (err) {
      if (timer) clearTimeout(timer);
      if (err && (err.name === 'AbortError' || err.code === 20)) {
        throw new ApiError('Downtify took too long to answer.', 0, null, 'timeout');
      }
      throw new ApiError('Cannot reach Downtify at ' + serverUrl + '. Check the server URL and your connection.', 0, null, 'network');
    }
    if (timer) clearTimeout(timer);

    const text = await response.text();
    let data = null;
    if (text) {
      try { data = JSON.parse(text); } catch (err) { data = null; }
    }
    if (!response.ok) {
      let message = detailMessage(data, response.status);
      if (response.status === 401) message = 'Your Downtify login is missing or expired. Sign in again.';
      if (response.status === 429) {
        const retry = response.headers && response.headers.get ? response.headers.get('Retry-After') : '';
        message = 'Too many attempts. Try again' + (retry ? ' in ' + retry + ' seconds.' : ' in a few minutes.');
      }
      throw new ApiError(message, response.status, data, detailCode(data));
    }
    return data;
  }

  function loginDevice(serverUrl, username, password, fetchImpl) {
    return requestJson(serverUrl, '', '/api/auth/token', {
      method: 'POST',
      auth: false,
      body: {
        username: username,
        password: password,
        device_name: 'Downtify YouTube Music',
        platform: 'Chrome extension'
      },
      fetchImpl: fetchImpl,
      timeoutMs: 20000
    });
  }

  // A browser session cookie is needed for routes that refuse device tokens
  // (monitor changes). The extension has host permission for the server, so
  // Chrome stores this cookie in the browser's cookie jar for that server.
  // The caller must also remove the cross-site Origin header for this server
  // (background.js ensureSessionOriginRule) so Downtify accepts the session.
  function loginBrowser(serverUrl, username, password, fetchImpl) {
    return requestJson(serverUrl, '', '/api/auth/login', {
      method: 'POST',
      session: true,
      body: { username: username, password: password },
      fetchImpl: fetchImpl,
      timeoutMs: 20000
    });
  }

  function logoutBrowser(serverUrl, fetchImpl) {
    return requestJson(serverUrl, '', '/api/auth/logout', {
      method: 'POST',
      session: true,
      body: {},
      fetchImpl: fetchImpl,
      timeoutMs: 15000
    });
  }

  function fetchAuthStatus(serverUrl, token, fetchImpl) {
    return requestJson(serverUrl, token, '/api/auth/status', { fetchImpl: fetchImpl, timeoutMs: 15000 });
  }

  function lookupLibrary(serverUrl, token, songs, fetchImpl) {
    return requestJson(serverUrl, token, '/api/library/lookup', {
      method: 'POST',
      body: { songs: songs, detailed: true },
      fetchImpl: fetchImpl,
      timeoutMs: 30000
    });
  }

  function resolveSongUrl(serverUrl, token, songUrl, fetchImpl) {
    return requestJson(serverUrl, token, '/api/song/url', {
      query: { url: songUrl },
      fetchImpl: fetchImpl,
      timeoutMs: 30000
    });
  }

  function searchSongs(serverUrl, token, query, fetchImpl) {
    return requestJson(serverUrl, token, '/api/songs/search', {
      query: { query: query },
      fetchImpl: fetchImpl,
      timeoutMs: 30000
    });
  }

  function queueBatch(serverUrl, token, songs, fetchImpl) {
    return requestJson(serverUrl, token, '/api/download/batch', {
      method: 'POST',
      body: { songs: songs, generate_m3u: false, skip_if_in_library: true },
      fetchImpl: fetchImpl,
      timeoutMs: 30000
    });
  }

  function fetchQueue(serverUrl, token, fetchImpl) {
    return requestJson(serverUrl, token, '/api/queue', { fetchImpl: fetchImpl, timeoutMs: 15000 });
  }

  function fetchLikes(serverUrl, token, fetchImpl, useSession) {
    return requestJson(serverUrl, token, '/api/likes', {
      fetchImpl: fetchImpl,
      timeoutMs: 20000,
      session: !!useSession
    });
  }

  function setLike(serverUrl, token, file, liked, fetchImpl, useSession) {
    return requestJson(serverUrl, token, '/api/likes', {
      method: 'PUT',
      body: { file: file, liked: liked !== false },
      fetchImpl: fetchImpl,
      timeoutMs: 20000,
      session: !!useSession
    });
  }

  function clearLikes(serverUrl, token, fetchImpl, useSession) {
    return requestJson(serverUrl, token, '/api/likes/clear', {
      method: 'POST',
      body: {},
      fetchImpl: fetchImpl,
      timeoutMs: 30000,
      session: !!useSession
    });
  }

  function fetchMonitors(serverUrl, token, fetchImpl) {
    return requestJson(serverUrl, token, '/api/monitor/playlists', { fetchImpl: fetchImpl, timeoutMs: 20000 });
  }

  function addMonitor(serverUrl, payload, fetchImpl) {
    return requestJson(serverUrl, '', '/api/monitor/playlists', {
      method: 'POST',
      session: true,
      body: payload || {},
      fetchImpl: fetchImpl,
      timeoutMs: 60000
    });
  }

  function foldText(text) {
    let value = String(text == null ? '' : text);
    if (value.normalize) value = value.normalize('NFD');
    return value.replace(/[\u0300-\u036f]/g, '').toLowerCase();
  }

  function cleanTitleForLookup(title) {
    const original = String(title == null ? '' : title).replace(/\s+/g, ' ').trim();
    let text = original;
    const tag = '(?:official\\s+)?(?:music\\s+)?(?:video|audio|visuali[sz]er|lyric(?:s)?(?:\\s+video)?|hd|hq|4k|mv|m/v|m\\s*/\\s*v)';
    text = text.replace(new RegExp('\\s*[\\[(]\\s*' + tag + '\\s*[\\])]', 'gi'), ' ');
    text = text.replace(new RegExp('\\s*[-–—|]\\s*' + tag + '\\s*$', 'gi'), ' ');
    text = text.replace(/\s*[\[(][^)\]]*remaster[^)\]]*[\])]/gi, ' ');
    text = text.replace(/\s*[\[(]\s*(?:feat\.?|ft\.?|with)\b[^)\]]*[\])]/gi, ' ');
    text = text.replace(/\s+-\s+[^-]*remaster[^-]*$/i, ' ');
    text = text.replace(/\s+(?:feat\.?|ft\.?)\s+.*$/i, ' ');
    text = text.replace(/\s+/g, ' ').trim();
    return text || original;
  }

  function primaryArtist(artist) {
    let text = String(artist == null ? '' : artist).replace(/\s+-\s+Topic\s*$/i, '').trim();
    let first = text.split(/,|;| & /)[0].trim();
    first = first.replace(/\s+(?:feat\.?|ft\.?|featuring)\s+.*$/i, '').trim();
    return first || text;
  }

  function tokenize(text) {
    const folded = foldText(text).replace(/[^a-z0-9]+/g, ' ').trim();
    const stop = new Set(['the', 'a', 'an', 'and', 'of', 'to', 'feat', 'ft']);
    return folded.split(/\s+/).filter(function (token) { return token && !stop.has(token); });
  }

  function tokenDice(a, b) {
    const left = new Set(tokenize(a));
    const right = new Set(tokenize(b));
    if (!left.size || !right.size) return 0;
    let common = 0;
    for (const token of left) if (right.has(token)) common++;
    return (2 * common) / (left.size + right.size);
  }

  function titleSimilarity(a, b) {
    const left = foldText(cleanTitleForLookup(a)).replace(/[^a-z0-9]+/g, ' ').trim();
    const right = foldText(cleanTitleForLookup(b)).replace(/[^a-z0-9]+/g, ' ').trim();
    if (!left || !right) return 0;
    if (left === right) return 1;
    return tokenDice(left, right);
  }

  function artistSimilarity(a, b) {
    const left = foldText(primaryArtist(a)).replace(/[^a-z0-9]+/g, ' ').trim();
    const right = foldText(primaryArtist(b)).replace(/[^a-z0-9]+/g, ' ').trim();
    if (!left || !right) return 0;
    if (left === right || left.includes(right) || right.includes(left)) return 1;
    return tokenDice(left, right);
  }

  function chooseBestSearchResult(results, song) {
    if (!Array.isArray(results)) return null;
    let best = null;
    let bestScore = -1;
    for (const row of results) {
      if (!row || typeof row !== 'object') continue;
      const rowTitle = row.name || row.title || '';
      let rowArtist = row.artist || '';
      if (!rowArtist && Array.isArray(row.artists)) rowArtist = row.artists.filter(Boolean).join(', ');
      const tScore = titleSimilarity(song.title || '', rowTitle);
      const aScore = artistSimilarity(song.artist || '', rowArtist);
      let score = tScore * 0.65 + aScore * 0.35;
      if (song.artist && aScore < 0.2) score -= 0.25;
      const d1 = Number(song.duration) || 0;
      const d2 = Number(row.duration) || 0;
      if (d1 > 0 && d2 > 0) {
        const diff = Math.abs(d1 - d2);
        if (diff <= 3) score += 0.05;
        else if (diff > 25) score -= 0.15;
        else if (diff > 12) score -= 0.05;
      }
      if (score > bestScore) {
        bestScore = score;
        best = row;
      }
    }
    return best && bestScore >= 0.62 ? best : null;
  }

  function buildLookupSong(song, cleaned) {
    const title = cleaned ? cleanTitleForLookup(song.title) : String(song.title || '').trim();
    const artist = cleaned ? primaryArtist(song.artist) : String(song.artist || '').trim();
    const item = {
      id: song.key,
      name: title,
      title: title,
      artist: artist
    };
    if (song.videoId) {
      item.youtube_id = song.videoId;
      item.url = 'https://music.youtube.com/watch?v=' + song.videoId;
    }
    if (song.duration) item.duration = song.duration;
    return item;
  }

  function normalizeResolvedSong(resolved, fallbackSong) {
    if (!resolved || typeof resolved !== 'object' || Array.isArray(resolved)) return null;
    const song = Object.assign({}, resolved);
    const videoId = fallbackSong.videoId || '';
    if (!song.url && videoId) song.url = 'https://music.youtube.com/watch?v=' + videoId;
    if (!song.song_id && videoId) song.song_id = videoId;
    if (!song.name) song.name = song.title || fallbackSong.title || '';
    if (!Array.isArray(song.artists) || !song.artists.length) {
      if (song.artist) song.artists = [song.artist];
      else if (fallbackSong.artist) song.artists = [fallbackSong.artist];
    }
    return song;
  }

  return {
    ApiError: ApiError,
    normalizeServerUrl: normalizeServerUrl,
    originPattern: originPattern,
    requestJson: requestJson,
    loginDevice: loginDevice,
    loginBrowser: loginBrowser,
    logoutBrowser: logoutBrowser,
    fetchAuthStatus: fetchAuthStatus,
    lookupLibrary: lookupLibrary,
    resolveSongUrl: resolveSongUrl,
    searchSongs: searchSongs,
    queueBatch: queueBatch,
    fetchQueue: fetchQueue,
    fetchLikes: fetchLikes,
    setLike: setLike,
    clearLikes: clearLikes,
    fetchMonitors: fetchMonitors,
    addMonitor: addMonitor,
    foldText: foldText,
    cleanTitleForLookup: cleanTitleForLookup,
    primaryArtist: primaryArtist,
    titleSimilarity: titleSimilarity,
    artistSimilarity: artistSimilarity,
    chooseBestSearchResult: chooseBestSearchResult,
    buildLookupSong: buildLookupSong,
    normalizeResolvedSong: normalizeResolvedSong
  };
});
