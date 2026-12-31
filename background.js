/* Background service worker: Downtify login, library matching, downloads, queue checks. */
importScripts('downtify-api.js');

const api = globalThis.DTYMApi;
const DEFAULT_SERVER_URL = 'https://downtify.app.ackvyn.org';
const STORAGE_KEYS = ['serverUrl', 'token', 'username', 'role', 'serverName', 'userId'];
const MATCH_CACHE_KEY = 'matchCache';
const MATCH_CACHE_VERSION = 2;
const MATCH_CACHE_MAX = 5000;
const MATCH_CACHE_GROUPS_MAX = 500;
const CACHE_GROUP_KINDS = ['playlist', 'liked', 'artist', 'other'];
const OWNED_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const PENDING_JOB_MAX_MS = 12 * 60 * 60 * 1000;
const SESSION_ORIGIN_RULE_ID = 7301;
let sessionRuleHost = '';

// Chrome sends Origin: chrome-extension://... on POST requests from the
// service worker. Downtify allows a session cookie on a state change only
// when the request is same-site, so remove that header for this extension's
// requests to the configured server. Device-token requests ignore it.
async function ensureSessionOriginRule(serverUrl) {
  let host = '';
  try {
    host = new URL(api.normalizeServerUrl(serverUrl)).hostname;
  } catch (error) {
    return;
  }
  if (!host || sessionRuleHost === host) return;
  if (!chrome.declarativeNetRequest || !chrome.declarativeNetRequest.updateDynamicRules) {
    throw new Error('This browser cannot send the Downtify browser session. Reload the extension or update the browser.');
  }
  await chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds: [SESSION_ORIGIN_RULE_ID],
    addRules: [{
      id: SESSION_ORIGIN_RULE_ID,
      priority: 1,
      action: {
        type: 'modifyHeaders',
        requestHeaders: [{ header: 'origin', operation: 'remove' }]
      },
      condition: {
        requestDomains: [host],
        initiatorDomains: [chrome.runtime.id],
        resourceTypes: ['xmlhttprequest', 'other']
      }
    }]
  });
  sessionRuleHost = host;
}

async function getSettings() {
  const data = await chrome.storage.local.get(STORAGE_KEYS);
  return {
    serverUrl: data.serverUrl || DEFAULT_SERVER_URL,
    token: typeof data.token === 'string' ? data.token : '',
    username: data.username || '',
    role: data.role || '',
    serverName: data.serverName || '',
    userId: Number(data.userId) || 0
  };
}

async function clearToken() {
  await chrome.storage.local.remove(['token', 'username', 'role', 'serverName', 'userId']);
}

let cacheWriteChain = Promise.resolve();

function cacheScope(settings) {
  return String(settings.serverUrl || '') + '|' + String(settings.username || '');
}

function cacheCount(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return 0;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.floor(number));
}

function isValidCacheGroupKey(key, kind) {
  if (!key || key.length > 200 || /[\s"'\\]/.test(key)) return false;
  if (kind === 'liked') return key === 'liked';
  if (kind === 'other') return key === 'other';
  if (kind === 'playlist') {
    if (key.indexOf('playlist:') !== 0 || key.length <= 'playlist:'.length) return false;
    return key !== 'playlist:LM' && key !== 'playlist:LL';
  }
  if (kind === 'artist') return key.indexOf('artist:') === 0 && key.length > 'artist:'.length;
  return false;
}

function normalizeCacheGroupRecord(raw, kind) {
  const value = raw && typeof raw === 'object' ? raw : {};
  return {
    kind: kind,
    lastCheckedAt: cacheCount(value.lastCheckedAt),
    lastFullCheckAt: cacheCount(value.lastFullCheckAt),
    checkedCount: cacheCount(value.checkedCount),
    listedCount: cacheCount(value.listedCount),
    missingCount: cacheCount(value.missingCount)
  };
}

function normalizeCacheGroup(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const key = String(raw.key || '');
  const kind = String(raw.kind || '');
  if (CACHE_GROUP_KINDS.indexOf(kind) === -1 || !isValidCacheGroupKey(key, kind)) return null;
  return { key: key, kind: kind };
}

function sanitizeCacheGroups(raw) {
  const groups = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return groups;
  for (const key of Object.keys(raw)) {
    const value = raw[key];
    if (!value || typeof value !== 'object') continue;
    const group = normalizeCacheGroup({ key: key, kind: value.kind });
    if (!group) continue;
    groups[group.key] = normalizeCacheGroupRecord(value, group.kind);
  }
  return groups;
}

function touchCacheGroup(cache, group, now, full, counts) {
  if (!cache.groups || typeof cache.groups !== 'object' || Array.isArray(cache.groups)) cache.groups = {};
  const next = normalizeCacheGroupRecord(cache.groups[group.key], group.kind);
  next.lastCheckedAt = cacheCount(now);
  if (full) {
    const data = counts || {};
    next.lastFullCheckAt = next.lastCheckedAt;
    next.checkedCount = cacheCount(data.checkedCount);
    next.listedCount = cacheCount(data.listedCount);
    next.missingCount = cacheCount(data.missingCount);
  }
  cache.groups[group.key] = next;
}

function pruneMatchCache(cache) {
  const keys = Object.keys(cache.entries);
  if (keys.length > MATCH_CACHE_MAX) {
    keys.sort(function (a, b) {
      const left = Number(cache.entries[a] && (cache.entries[a].updatedAt || cache.entries[a].checkedAt)) || 0;
      const right = Number(cache.entries[b] && (cache.entries[b].updatedAt || cache.entries[b].checkedAt)) || 0;
      return left - right;
    });
    const remove = keys.length - MATCH_CACHE_MAX;
    for (let i = 0; i < remove; i++) delete cache.entries[keys[i]];
  }
  if (!cache.groups || typeof cache.groups !== 'object') {
    cache.groups = {};
    return;
  }
  const groupKeys = Object.keys(cache.groups);
  if (groupKeys.length <= MATCH_CACHE_GROUPS_MAX) return;
  groupKeys.sort(function (a, b) {
    const left = Number(cache.groups[a] && cache.groups[a].lastCheckedAt) || 0;
    const right = Number(cache.groups[b] && cache.groups[b].lastCheckedAt) || 0;
    return left - right;
  });
  const removeGroups = groupKeys.length - MATCH_CACHE_GROUPS_MAX;
  for (let i = 0; i < removeGroups; i++) delete cache.groups[groupKeys[i]];
}

async function readMatchCache(settings) {
  let stored = null;
  try {
    const data = await chrome.storage.local.get(MATCH_CACHE_KEY);
    stored = data && data[MATCH_CACHE_KEY] ? data[MATCH_CACHE_KEY] : null;
  } catch (error) {
    stored = null;
  }
  const scope = cacheScope(settings);
  const empty = { version: MATCH_CACHE_VERSION, scope: scope, entries: {}, groups: {} };
  // Version 1 stored only the shared song map. Keep those song results and
  // add the new group map; the next cache write saves the version 2 shape.
  if (!stored || (stored.version !== 1 && stored.version !== MATCH_CACHE_VERSION) ||
    stored.scope !== scope || !stored.entries || typeof stored.entries !== 'object' ||
    Array.isArray(stored.entries)) {
    return empty;
  }
  return {
    version: MATCH_CACHE_VERSION,
    scope: scope,
    entries: stored.entries,
    groups: sanitizeCacheGroups(stored.groups)
  };
}

async function writeMatchCache(settings, cache) {
  cache.version = MATCH_CACHE_VERSION;
  cache.scope = cacheScope(settings);
  if (!cache.entries || typeof cache.entries !== 'object' || Array.isArray(cache.entries)) cache.entries = {};
  cache.groups = sanitizeCacheGroups(cache.groups);
  pruneMatchCache(cache);
  await chrome.storage.local.set({ [MATCH_CACHE_KEY]: cache });
}

function migrateV1MatchCache(settings) {
  const work = cacheWriteChain.then(async function () {
    try {
      const current = await getSettings();
      if (!current.token || cacheScope(current) !== cacheScope(settings)) return;
      const data = await chrome.storage.local.get(MATCH_CACHE_KEY);
      const stored = data && data[MATCH_CACHE_KEY] ? data[MATCH_CACHE_KEY] : null;
      const scope = cacheScope(settings);
      if (!stored || stored.version !== 1 || stored.scope !== scope ||
        !stored.entries || typeof stored.entries !== 'object' || Array.isArray(stored.entries)) return;
      await writeMatchCache(settings, {
        version: MATCH_CACHE_VERSION,
        scope: scope,
        entries: stored.entries,
        groups: {}
      });
    } catch (error) {}
  });
  cacheWriteChain = work.then(function () {}, function () {});
  return work;
}

function mutateMatchCache(settings, mutator) {
  const work = cacheWriteChain.then(async function () {
    try {
      // Ignore late responses from a previous account or a signed-out session.
      const current = await getSettings();
      if (!current.token || cacheScope(current) !== cacheScope(settings)) return;
      const cache = await readMatchCache(settings);
      const changed = mutator(cache);
      if (changed === false) return;
      await writeMatchCache(settings, cache);
    } catch (error) {}
  });
  cacheWriteChain = work.then(function () {}, function () {});
  return work;
}

function cacheOwnedEntry(entry, file, match, checkedAt, now) {
  return {
    state: 'owned',
    file: file || '',
    match: match || '',
    libraryTitle: (entry && entry.libraryTitle) || '',
    libraryArtist: (entry && entry.libraryArtist) || '',
    checkedAt: checkedAt,
    updatedAt: now,
    job: null
  };
}

function cacheMissingEntry(entry, job, checkedAt, now) {
  return {
    state: 'missing',
    file: '',
    match: '',
    libraryTitle: '',
    libraryArtist: '',
    checkedAt: checkedAt,
    updatedAt: now,
    job: job || null
  };
}

async function markCacheOwned(settings, key, file, match) {
  if (!key) return;
  await mutateMatchCache(settings, function (cache) {
    const prev = cache.entries[key] || null;
    const now = Date.now();
    cache.entries[key] = cacheOwnedEntry(prev, file, match, now, now);
  });
}

function configResponse(settings, extra) {
  return Object.assign({
    ok: true,
    serverUrl: settings.serverUrl,
    signedIn: !!settings.token,
    username: settings.username || '',
    role: settings.role || '',
    serverName: settings.serverName || ''
  }, extra || {});
}

async function authFailureResponse(error) {
  if (error instanceof api.ApiError && error.status === 401) {
    await clearToken();
    return { ok: false, code: 'unauthorized', error: 'Your Downtify login expired. Sign in again.' };
  }
  return null;
}

async function handleLogin(message) {
  const serverUrl = api.normalizeServerUrl(message.serverUrl || DEFAULT_SERVER_URL);
  const username = String(message.username || '').trim();
  const password = String(message.password || '');
  if (!username || !password) {
    return { ok: false, error: 'Enter your username and password.' };
  }
  let result;
  try {
    result = await api.loginDevice(serverUrl, username, password);
  } catch (error) {
    return {
      ok: false,
      error: error && error.message ? error.message : 'Sign-in failed.',
      code: error && error.code ? error.code : ''
    };
  }
  if (!result || typeof result.token !== 'string' || !result.token) {
    return { ok: false, error: 'Downtify did not return a login token.' };
  }
  try {
    await ensureSessionOriginRule(serverUrl);
    const browserLogin = await api.loginBrowser(serverUrl, username, password);
    if (!browserLogin || browserLogin.signed_in === false) {
      return { ok: false, error: 'Downtify did not start the browser session needed for monitors.' };
    }
  } catch (error) {
    return {
      ok: false,
      error: error && error.message
        ? 'Could not start the browser session needed for monitors: ' + error.message
        : 'Could not start the browser session needed for monitors.',
      code: error && error.code ? error.code : ''
    };
  }
  const user = result.user || {};
  const server = result.server || {};
  let userId = Number(user.id) || 0;
  if (!userId) {
    // The device login answer has no user id; the status route does.
    try {
      const status = await api.fetchAuthStatus(serverUrl, result.token);
      userId = Number(status && status.user && status.user.id) || 0;
    } catch (error) {}
  }
  const next = {
    serverUrl: serverUrl,
    token: result.token,
    username: user.username || username,
    role: user.role || '',
    serverName: server.name || '',
    userId: userId
  };
  await chrome.storage.local.set(next);
  return configResponse(next);
}

async function handleLogout() {
  const before = await getSettings();
  if (before.serverUrl) {
    try {
      await ensureSessionOriginRule(before.serverUrl);
      await api.logoutBrowser(before.serverUrl);
    } catch (error) {}
  }
  await clearToken();
  const settings = await getSettings();
  return configResponse(settings);
}

async function handleVerify() {
  const settings = await getSettings();
  if (!settings.token) return configResponse(settings);
  try {
    const status = await api.fetchAuthStatus(settings.serverUrl, settings.token);
    if (!status || status.signed_in === false) {
      await clearToken();
      return {
        ok: true,
        serverUrl: settings.serverUrl,
        signedIn: false,
        expired: true,
        error: 'Your login expired. Sign in again.'
      };
    }
    const user = status.user || {};
    const patch = {};
    if (user.username) patch.username = user.username;
    if (user.role) patch.role = user.role;
    if (user.id) patch.userId = Number(user.id) || 0;
    if (Object.keys(patch).length) await chrome.storage.local.set(patch);
    return configResponse(Object.assign({}, settings, patch));
  } catch (error) {
    const authFail = await authFailureResponse(error);
    if (authFail) {
      return {
        ok: true,
        serverUrl: settings.serverUrl,
        signedIn: false,
        expired: true,
        error: authFail.error
      };
    }
    return {
      ok: false,
      serverUrl: settings.serverUrl,
      signedIn: true,
      username: settings.username,
      role: settings.role,
      serverName: settings.serverName,
      error: error && error.message ? error.message : 'Could not reach Downtify right now.'
    };
  }
}

function normalizeIncomingSongs(rawSongs) {
  const list = Array.isArray(rawSongs) ? rawSongs : [];
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    const key = String(raw.key || '').trim();
    const videoId = String(raw.videoId || '').trim();
    const title = String(raw.title || '').trim().slice(0, 300);
    if (!key || !title) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      key: key,
      videoId: videoId,
      title: title,
      artist: String(raw.artist || '').trim().slice(0, 200),
      duration: Number(raw.duration) || 0,
      kind: raw.kind === 'video' ? 'video' : 'song'
    });
    if (out.length >= 2000) break;
  }
  return out;
}

function collectMatches(response, lookupSongs, results, matchPrefix) {
  if (!response || !Array.isArray(response.matches)) {
    throw new Error('Downtify returned an unexpected library answer.');
  }
  const byId = new Map();
  for (const song of lookupSongs) byId.set(song.key, song);
  for (const item of response.matches) {
    if (!item || typeof item !== 'object') continue;
    let song = item.id != null ? byId.get(String(item.id)) : null;
    if (!song && Number.isInteger(item.input_index)) song = lookupSongs[item.input_index] || null;
    if (!song) continue;
    const row = item.row && typeof item.row === 'object' ? item.row : {};
    results[song.key] = {
      state: 'owned',
      file: typeof row.file === 'string' ? row.file : '',
      match: (matchPrefix || '') + String(item.match || ''),
      libraryTitle: typeof row.title === 'string' ? row.title : '',
      libraryArtist: typeof row.artist === 'string' ? row.artist : ''
    };
  }
}

async function handleMatchSongs(message) {
  const songs = normalizeIncomingSongs(message.songs);
  if (!songs.length) return { ok: true, results: {} };
  const settings = await getSettings();
  if (!settings.token) {
    return { ok: false, code: 'not_signed_in', error: 'Sign in to Downtify first.' };
  }
  try {
    const results = {};
    for (let start = 0; start < songs.length; start += 200) {
      const chunk = songs.slice(start, start + 200);
      const rawList = chunk.map(function (song) { return api.buildLookupSong(song, false); });
      const rawResponse = await api.lookupLibrary(settings.serverUrl, settings.token, rawList);
      collectMatches(rawResponse, chunk, results, '');

      const missing = chunk.filter(function (song) { return !results[song.key]; });
      const variants = missing.filter(function (song) {
        const raw = api.buildLookupSong(song, false);
        const cleaned = api.buildLookupSong(song, true);
        return raw.name !== cleaned.name || raw.artist !== cleaned.artist;
      });
      if (variants.length) {
        const cleanedList = variants.map(function (song) { return api.buildLookupSong(song, true); });
        const cleanedResponse = await api.lookupLibrary(settings.serverUrl, settings.token, cleanedList);
        collectMatches(cleanedResponse, variants, results, 'cleaned_');
      }
      for (const song of missing) {
        if (!results[song.key]) results[song.key] = { state: 'missing' };
      }
    }
    const checkedAt = Date.now();
    const group = normalizeCacheGroup(message.group);
    await mutateMatchCache(settings, function (cache) {
      for (const song of songs) {
        const result = results[song.key];
        if (!result) continue;
        const prev = cache.entries[song.key] || null;
        if (result.state === 'owned') {
          cache.entries[song.key] = {
            state: 'owned',
            file: result.file || '',
            match: result.match || '',
            libraryTitle: result.libraryTitle || '',
            libraryArtist: result.libraryArtist || '',
            checkedAt: checkedAt,
            updatedAt: checkedAt,
            job: null
          };
        } else {
          const job = prev && prev.job && (prev.job.status === 'queued' || prev.job.status === 'downloading')
            ? prev.job : null;
          cache.entries[song.key] = cacheMissingEntry(prev, job, checkedAt, checkedAt);
        }
        result.checkedAt = checkedAt;
      }
      if (group) touchCacheGroup(cache, group, checkedAt, false);
    });
    return { ok: true, results: results };
  } catch (error) {
    const authFail = await authFailureResponse(error);
    if (authFail) return authFail;
    return { ok: false, error: error && error.message ? error.message : 'Could not check your Downtify library.' };
  }
}

function normalizeDownloadSong(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  return {
    key: String(source.key || '').trim(),
    videoId: String(source.videoId || '').trim(),
    title: String(source.title || '').trim().slice(0, 300),
    artist: String(source.artist || '').trim().slice(0, 200),
    duration: Number(source.duration) || 0,
    kind: source.kind === 'video' ? 'video' : 'song'
  };
}

async function downloadOneSong(settings, song, cacheOps) {
  let resolved = null;
  let resolveError = '';
  if (song.videoId) {
    try {
      const resolvedRow = await api.resolveSongUrl(
        settings.serverUrl,
        settings.token,
        'https://music.youtube.com/watch?v=' + song.videoId
      );
      resolved = api.normalizeResolvedSong(resolvedRow, song);
    } catch (error) {
      if (error instanceof api.ApiError && error.status === 401) throw error;
      resolveError = error && error.message ? error.message : 'Could not resolve the song.';
    }
  }

  if (!resolved) {
    const query = [api.cleanTitleForLookup(song.title), api.primaryArtist(song.artist)].filter(Boolean).join(' ').trim();
    const searchRows = await api.searchSongs(settings.serverUrl, settings.token, query);
    const pick = api.chooseBestSearchResult(searchRows, song);
    if (!pick) {
      throw new Error(resolveError
        ? 'Could not resolve this song (' + resolveError + ') and no close match was found.'
        : 'Downtify could not find a matching song for this row.');
    }
    let pickResolved = null;
    if (typeof pick.url === 'string' && /^https?:\/\//i.test(pick.url)) {
      try {
        const pickedRow = await api.resolveSongUrl(settings.serverUrl, settings.token, pick.url);
        pickResolved = api.normalizeResolvedSong(pickedRow, song);
      } catch (error) {
        if (error instanceof api.ApiError && error.status === 401) throw error;
      }
    }
    resolved = pickResolved || api.normalizeResolvedSong(pick, song);
    if (!resolved) throw new Error('Downtify returned a match without download data.');
  }

  const batch = await api.queueBatch(settings.serverUrl, settings.token, [resolved]);
  const jobIds = batch && Array.isArray(batch.job_ids) ? batch.job_ids : [];
  if (jobIds.length) {
    const jobId = String(jobIds[0] || '');
    const now = Date.now();
    if (song.key) {
      if (Array.isArray(cacheOps)) {
        cacheOps.push({ key: song.key, kind: 'queued', jobId: jobId, now: now });
      } else {
        await mutateMatchCache(settings, function (cache) {
          const prev = cache.entries[song.key] || null;
          cache.entries[song.key] = cacheMissingEntry(prev, {
            status: 'queued',
            jobId: jobId,
            progress: 0,
            since: now
          }, (prev && prev.checkedAt) || now, now);
        });
      }
    }
    return { ok: true, state: 'queued', jobId: jobId };
  }
  const already = batch && Array.isArray(batch.already_in_library) ? batch.already_in_library : [];
  if (already.length) {
    const file = already[0] && already[0].filename ? String(already[0].filename) : '';
    if (song.key) {
      if (Array.isArray(cacheOps)) {
        cacheOps.push({ key: song.key, kind: 'owned', file: file, match: 'already_in_library', now: Date.now() });
      } else {
        await markCacheOwned(settings, song.key, file, 'already_in_library');
      }
    }
    return { ok: true, state: 'owned', file: file };
  }
  if (batch && batch.count === 0) {
    if (song.key) {
      if (Array.isArray(cacheOps)) {
        cacheOps.push({ key: song.key, kind: 'owned', file: '', match: 'already_in_library', now: Date.now() });
      } else {
        await markCacheOwned(settings, song.key, '', 'already_in_library');
      }
    }
    return { ok: true, state: 'owned', file: '' };
  }
  return { ok: false, error: 'Downtify did not queue the download.' };
}

async function applyDownloadCacheOps(settings, ops) {
  if (!ops || !ops.length) return;
  await mutateMatchCache(settings, function (cache) {
    let changed = false;
    const fallbackNow = Date.now();
    for (const op of ops) {
      if (!op || !op.key) continue;
      const prev = cache.entries[op.key] || null;
      const now = Number(op.now) || fallbackNow;
      if (op.kind === 'owned') {
        cache.entries[op.key] = cacheOwnedEntry(prev, op.file || '', op.match || 'already_in_library', now, now);
        changed = true;
      } else if (op.kind === 'queued') {
        cache.entries[op.key] = cacheMissingEntry(prev, {
          status: 'queued',
          jobId: op.jobId || '',
          progress: 0,
          since: now
        }, (prev && prev.checkedAt) || now, now);
        changed = true;
      }
    }
    return changed;
  });
}

async function handleDownloadSong(message) {
  const song = normalizeDownloadSong(message.song);
  if (!song.title) return { ok: false, error: 'This row has no song title.' };
  const settings = await getSettings();
  if (!settings.token) {
    return { ok: false, code: 'not_signed_in', error: 'Sign in to Downtify first.' };
  }
  try {
    return await downloadOneSong(settings, song);
  } catch (error) {
    const authFail = await authFailureResponse(error);
    if (authFail) return authFail;
    return { ok: false, error: error && error.message ? error.message : 'Could not start the download.' };
  }
}

function isSupportedDownloadUrl(raw) {
  let parsed;
  try {
    parsed = new URL(raw);
  } catch (error) {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  const host = parsed.hostname.toLowerCase();
  const domains = ['youtube.com', 'youtu.be', 'spotify.com', 'soundcloud.com'];
  return domains.some(function (domain) {
    return host === domain || host.endsWith('.' + domain);
  });
}

async function handleCheckDownloadUrl(message) {
  const url = String(message.url || '').trim();
  if (!/^https?:\/\/[^\s]+$/i.test(url) || !isSupportedDownloadUrl(url)) {
    return { ok: false, error: 'Only YouTube, Spotify and SoundCloud links are supported.' };
  }
  const settings = await getSettings();
  if (!settings.token) {
    return { ok: false, code: 'not_signed_in', error: 'Sign in to Downtify first.' };
  }
  try {
    const resolvedRow = await api.resolveSongUrl(settings.serverUrl, settings.token, url);
    const resolved = api.normalizeResolvedSong(resolvedRow, { title: url });
    if (!resolved) return { ok: false, error: 'Downtify returned no song data for this link.' };
    const title = String(resolved.name || resolved.title || '').trim();
    let artist = '';
    if (Array.isArray(resolved.artists) && resolved.artists.length) {
      artist = resolved.artists.filter(Boolean).join(', ');
    } else if (resolved.artist) {
      artist = String(resolved.artist);
    }
    const lookupTitle = title || api.cleanTitleForLookup(url);
    const lookupSong = {
      id: 'url-check',
      name: lookupTitle,
      title: lookupTitle,
      artist: artist,
      url: resolved.url || url
    };
    if (resolved.song_id) lookupSong.youtube_id = String(resolved.song_id);
    const lookup = await api.lookupLibrary(settings.serverUrl, settings.token, [lookupSong]);
    const matches = lookup && Array.isArray(lookup.matches) ? lookup.matches : [];
    if (matches.length) {
      const row = matches[0] && matches[0].row && typeof matches[0].row === 'object' ? matches[0].row : {};
      return { ok: true, state: 'owned', file: typeof row.file === 'string' ? row.file : '' };
    }
    return { ok: true, state: 'missing' };
  } catch (error) {
    const authFail = await authFailureResponse(error);
    if (authFail) return authFail;
    return { ok: false, error: error && error.message ? error.message : 'Could not check your Downtify library.' };
  }
}

async function handleDownloadUrl(message) {
  const url = String(message.url || '').trim();
  if (!/^https?:\/\/[^\s]+$/i.test(url) || !isSupportedDownloadUrl(url)) {
    return { ok: false, error: 'Only YouTube, Spotify and SoundCloud links are supported.' };
  }
  const settings = await getSettings();
  if (!settings.token) {
    return { ok: false, code: 'not_signed_in', error: 'Sign in to Downtify first.' };
  }
  try {
    const resolvedRow = await api.resolveSongUrl(settings.serverUrl, settings.token, url);
    const resolved = api.normalizeResolvedSong(resolvedRow, { title: url });
    if (!resolved) return { ok: false, error: 'Downtify returned no download data for this link.' };
    const batch = await api.queueBatch(settings.serverUrl, settings.token, [resolved]);
    const jobIds = batch && Array.isArray(batch.job_ids) ? batch.job_ids : [];
    if (jobIds.length) return { ok: true, state: 'queued', jobId: String(jobIds[0] || '') };
    const already = batch && Array.isArray(batch.already_in_library) ? batch.already_in_library : [];
    if (already.length || (batch && batch.count === 0)) {
      const file = already[0] && already[0].filename ? String(already[0].filename) : '';
      return { ok: true, state: 'owned', file: file };
    }
    return { ok: false, error: 'Downtify did not queue the download.' };
  } catch (error) {
    const authFail = await authFailureResponse(error);
    if (authFail) return authFail;
    return { ok: false, error: error && error.message ? error.message : 'Could not start the download.' };
  }
}

async function handleDownloadSongs(message) {
  const songs = normalizeIncomingSongs(message.songs);
  if (!songs.length) return { ok: true, results: [] };
  const settings = await getSettings();
  if (!settings.token) {
    return { ok: false, code: 'not_signed_in', error: 'Sign in to Downtify first.' };
  }
  const results = new Array(songs.length);
  const cacheOps = [];
  let authFail = null;
  let next = 0;
  const concurrency = Math.min(4, songs.length);
  async function worker() {
    while (!authFail) {
      const index = next++;
      if (index >= songs.length) return;
      const song = songs[index];
      try {
        const result = await downloadOneSong(settings, song, cacheOps);
        results[index] = Object.assign({ key: song.key }, result);
      } catch (error) {
        if (error instanceof api.ApiError && error.status === 401) {
          authFail = await authFailureResponse(error);
          return;
        }
        results[index] = {
          key: song.key,
          ok: false,
          error: error && error.message ? error.message : 'Could not start the download.'
        };
      }
    }
  }
  await Promise.all(Array.from({ length: concurrency }, function () { return worker(); }));
  if (authFail) return authFail;
  await applyDownloadCacheOps(settings, cacheOps);
  return { ok: true, results: results.filter(Boolean) };
}

async function handleCheckQueue(message) {
  const items = Array.isArray(message.items) ? message.items.slice(0, 500) : [];
  if (!items.length) return { ok: true, statuses: {} };
  const settings = await getSettings();
  if (!settings.token) {
    return { ok: false, code: 'not_signed_in', error: 'Sign in to Downtify first.' };
  }
  try {
    const queue = await api.fetchQueue(settings.serverUrl, settings.token);
    const rows = Array.isArray(queue) ? queue : [];
    const statuses = {};
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const key = String(item.key || '');
      if (!key) continue;
      const wantedJob = String(item.jobId || '');
      const wantedVideo = String(item.videoId || '');
      let best = null;
      let bestScore = 0;
      for (const row of rows) {
        if (!row || typeof row !== 'object') continue;
        const s = row.song && typeof row.song === 'object' ? row.song : {};
        let score = 0;
        if (wantedJob && (s.song_id === wantedJob || s.url === wantedJob)) score = 4;
        else if (wantedVideo && (s.song_id === wantedVideo || s.video_id === wantedVideo ||
          (typeof s.url === 'string' && s.url.indexOf(wantedVideo) !== -1))) score = 3;
        else if (wantedJob && typeof s.url === 'string' && s.url.indexOf(wantedJob) !== -1) score = 2;
        if (!score) continue;
        const active = row.status === 'queued' || row.status === 'downloading';
        const currentActive = best && (best.row.status === 'queued' || best.row.status === 'downloading');
        if (!best || score > bestScore || (score === bestScore && active && !currentActive)) {
          best = { row: row, score: score };
          bestScore = score;
        }
      }
      if (best) {
        const row = best.row;
        statuses[key] = {
          status: String(row.status || ''),
          progress: Number(row.progress) || 0,
          message: row.message ? String(row.message) : '',
          filename: row.filename ? String(row.filename) : ''
        };
      }
    }
    const now = Date.now();
    const itemByKey = new Map();
    for (const item of items) {
      if (item && typeof item === 'object' && item.key) itemByKey.set(String(item.key), item);
    }
    await mutateMatchCache(settings, function (cache) {
      let changed = false;
      for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        const key = String(item.key || '');
        if (!key) continue;
        const status = statuses[key];
        const prev = cache.entries[key] || null;
        if (!status) {
          // Keep the pending job on the first misses. The content script asks for
          // this flag only after its own queue reconciliation has given up.
          const meta = itemByKey.get(key) || {};
          if (meta.finalMiss && prev && prev.job) {
            cache.entries[key] = Object.assign({}, prev, { job: null, updatedAt: now });
            changed = true;
          }
          continue;
        }
        if (status.status === 'done') {
          const file = status.filename || (prev && prev.file) || '';
          if (prev && prev.state === 'owned' && !prev.job && prev.file === file) continue;
          cache.entries[key] = cacheOwnedEntry(prev, file, (prev && prev.match) || 'queue_done', now, now);
          changed = true;
        } else if (status.status === 'queued' || status.status === 'downloading') {
          const meta = itemByKey.get(key) || {};
          const jobId = meta.jobId || (prev && prev.job && prev.job.jobId) || '';
          const progress = Number(status.progress) || 0;
          if (prev && prev.state === 'missing' && prev.job && prev.job.status === status.status &&
            prev.job.jobId === jobId && Number(prev.job.progress) === progress) continue;
          cache.entries[key] = cacheMissingEntry(prev, {
            status: status.status,
            jobId: jobId,
            progress: progress,
            since: (prev && prev.job && prev.job.since) || now
          }, (prev && prev.checkedAt) || now, now);
          changed = true;
        } else if (status.status === 'error') {
          if (prev && prev.state === 'missing' && !prev.job) continue;
          cache.entries[key] = cacheMissingEntry(prev, null, (prev && prev.checkedAt) || now, now);
          changed = true;
        }
      }
      if (!changed) return false;
    });
    return { ok: true, statuses: statuses };
  } catch (error) {
    const authFail = await authFailureResponse(error);
    if (authFail) return authFail;
    return { ok: false, error: error && error.message ? error.message : 'Could not read the Downtify queue.' };
  }
}

function queueSnapshotItem(row) {
  const song = row && row.song && typeof row.song === 'object' ? row.song : {};
  const url = typeof song.url === 'string' ? song.url : '';
  let videoId = '';
  const watchMatch = url.match(/[?&]v=([A-Za-z0-9_-]{11})/);
  if (watchMatch) videoId = watchMatch[1];
  else if (typeof song.song_id === 'string' && /^[A-Za-z0-9_-]{11}$/.test(song.song_id)) videoId = song.song_id;
  else if (/^[A-Za-z0-9_-]{11}$/.test(url)) videoId = url;
  return {
    videoId: videoId,
    songId: typeof song.song_id === 'string' ? song.song_id : '',
    status: row && row.status ? String(row.status) : '',
    progress: Number(row && row.progress) || 0,
    message: row && row.message ? String(row.message) : '',
    filename: row && row.filename ? String(row.filename) : ''
  };
}

async function handleGetQueueSnapshot() {
  const settings = await getSettings();
  if (!settings.token) {
    return { ok: false, code: 'not_signed_in', error: 'Sign in to Downtify first.' };
  }
  try {
    const queue = await api.fetchQueue(settings.serverUrl, settings.token);
    const rows = Array.isArray(queue) ? queue : [];
    const items = [];
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const item = queueSnapshotItem(row);
      if (!item.videoId && !item.songId) continue;
      items.push(item);
      if (items.length >= 500) break;
    }
    const now = Date.now();
    if (items.length) {
      await mutateMatchCache(settings, function (cache) {
        let changed = false;
        for (const item of items) {
          if (!item.videoId) continue;
          const key = 'yt:' + item.videoId;
          const prev = cache.entries[key] || null;
          const checkedAt = (prev && prev.checkedAt) || now;
          if (item.status === 'done') {
            const file = item.filename || (prev && prev.file) || '';
            if (prev && prev.state === 'owned' && !prev.job && prev.file === file) continue;
            cache.entries[key] = cacheOwnedEntry(prev, file, (prev && prev.match) || 'queue_done', now, now);
            changed = true;
          } else if (item.status === 'queued' || item.status === 'downloading') {
            const jobId = item.songId || (prev && prev.job && prev.job.jobId) || '';
            const progress = Number(item.progress) || 0;
            if (prev && prev.state === 'missing' && prev.job && prev.job.status === item.status &&
              prev.job.jobId === jobId && Number(prev.job.progress) === progress) continue;
            cache.entries[key] = cacheMissingEntry(prev, {
              status: item.status,
              jobId: jobId,
              progress: progress,
              since: (prev && prev.job && prev.job.since) || now
            }, checkedAt, now);
            changed = true;
          } else if (item.status === 'error') {
            if (prev && prev.state === 'missing' && !prev.job) continue;
            cache.entries[key] = cacheMissingEntry(prev, null, checkedAt, now);
            changed = true;
          }
        }
        if (!changed) return false;
      });
    }
    return { ok: true, items: items };
  } catch (error) {
    const authFail = await authFailureResponse(error);
    if (authFail) return authFail;
    return { ok: false, error: error && error.message ? error.message : 'Could not read the Downtify queue.' };
  }
}

async function handleGetCache() {
  const settings = await getSettings();
  if (!settings.token) return { ok: true, entries: {}, groups: {}, ownedTtlMs: OWNED_CACHE_TTL_MS };
  try {
    await migrateV1MatchCache(settings);
    const cache = await readMatchCache(settings);
    const now = Date.now();
    const entries = {};
    for (const key of Object.keys(cache.entries)) {
      const entry = cache.entries[key];
      if (!entry || typeof entry !== 'object') continue;
      const copy = Object.assign({}, entry);
      if (copy.job) {
        const since = Number(copy.job.since) || 0;
        const active = copy.job.status === 'queued' || copy.job.status === 'downloading';
        if (!active || !since || now - since > PENDING_JOB_MAX_MS) copy.job = null;
      }
      entries[key] = copy;
    }
    const groups = sanitizeCacheGroups(cache.groups);
    return { ok: true, entries: entries, groups: groups, ownedTtlMs: OWNED_CACHE_TTL_MS };
  } catch (error) {
    return { ok: true, entries: {}, groups: {}, ownedTtlMs: OWNED_CACHE_TTL_MS };
  }
}

async function handleMarkGroupChecked(message) {
  const group = normalizeCacheGroup(message && message.group);
  if (!group) return { ok: false, error: 'Invalid cache group.' };
  const settings = await getSettings();
  if (!settings.token) {
    return { ok: false, code: 'not_signed_in', error: 'Sign in to Downtify first.' };
  }
  const now = Date.now();
  await mutateMatchCache(settings, function (cache) {
    touchCacheGroup(cache, group, now, true, {
      checkedCount: message.checkedCount,
      listedCount: message.listedCount,
      missingCount: message.missingCount
    });
    return true;
  });
  return { ok: true };
}

function normalizeMonitorWatch(row) {
  if (!row || typeof row !== 'object') return null;
  const releaseTypes = Array.isArray(row.release_types)
    ? row.release_types.map(function (type) { return String(type || '').trim().toLowerCase(); })
      .filter(function (type) { return type === 'album' || type === 'single' || type === 'ep'; })
    : [];
  return {
    id: row.id != null ? row.id : '',
    spotify_id: typeof row.spotify_id === 'string' ? row.spotify_id : '',
    name: typeof row.name === 'string' ? row.name : '',
    url: typeof row.url === 'string' ? row.url : '',
    kind: typeof row.kind === 'string' ? row.kind : '',
    source: typeof row.source === 'string' ? row.source : '',
    enabled: row.enabled !== false,
    interval_minutes: Number(row.interval_minutes) || 0,
    release_types: releaseTypes,
    new_only: !!row.new_only,
    last_checked: row.last_checked || null,
    last_track_count: Number(row.last_track_count) || 0,
    created_at: typeof row.created_at === 'string' ? row.created_at : '',
    user_id: Number(row.user_id) || 0
  };
}

async function handleGetMonitors() {
  const settings = await getSettings();
  if (!settings.token) {
    return { ok: false, code: 'not_signed_in', error: 'Sign in to Downtify first.' };
  }
  try {
    let userId = Number(settings.userId) || 0;
    if (!userId) {
      try {
        const status = await api.fetchAuthStatus(settings.serverUrl, settings.token);
        const id = status && status.user ? Number(status.user.id) : 0;
        if (id) {
          userId = id;
          await chrome.storage.local.set({ userId: id });
        }
      } catch (error) {
        if (error instanceof api.ApiError && error.status === 401) {
          const authFail = await authFailureResponse(error);
          if (authFail) return authFail;
        }
      }
    }
    const rows = await api.fetchMonitors(settings.serverUrl, settings.token);
    const watches = [];
    for (const row of Array.isArray(rows) ? rows : []) {
      const watch = normalizeMonitorWatch(row);
      if (!watch) continue;
      // Admins get every watch from the server. Only the user's own watch
      // counts as already monitored here.
      if (userId && watch.user_id && watch.user_id !== userId) continue;
      watches.push(watch);
    }
    return { ok: true, watches: watches };
  } catch (error) {
    const authFail = await authFailureResponse(error);
    if (authFail) return authFail;
    return { ok: false, error: error && error.message ? error.message : 'Could not load Downtify monitors.' };
  }
}

async function handleAddMonitor(message) {
  const settings = await getSettings();
  if (!settings.token) {
    return { ok: false, code: 'not_signed_in', error: 'Sign in to Downtify first.' };
  }
  const url = String(message && message.url ? message.url : '').trim();
  if (!url) return { ok: false, error: 'This page has no link that Downtify can monitor.' };
  const payload = {
    url: url,
    interval_minutes: Math.max(1, Math.round(Number(message && message.interval_minutes) || 60))
  };
  if (message && message.kind === 'artist') {
    payload.new_only = !!message.new_only;
    const types = Array.isArray(message.release_types)
      ? message.release_types.map(function (type) { return String(type || '').trim().toLowerCase(); })
        .filter(function (type) { return type === 'album' || type === 'single' || type === 'ep'; })
      : [];
    if (types.length) payload.release_types = types;
  }
  try {
    await ensureSessionOriginRule(settings.serverUrl);
    const row = await api.addMonitor(settings.serverUrl, payload);
    return { ok: true, watch: normalizeMonitorWatch(row) };
  } catch (error) {
    const authFail = await authFailureResponse(error);
    if (authFail) return authFail;
    if (error instanceof api.ApiError && error.status === 409) {
      return {
        ok: false,
        code: 'already_monitored',
        error: error.message || 'This item is already monitored.'
      };
    }
    if (error instanceof api.ApiError && error.status === 403) {
      return {
        ok: false,
        code: 'browser_login_required',
        error: 'Downtify did not accept the browser session. Sign out and sign in again.'
      };
    }
    return { ok: false, error: error && error.message ? error.message : 'Could not start the monitor.' };
  }
}

async function handleOpenOptions() {
  try {
    await chrome.tabs.create({ url: chrome.runtime.getURL('popup.html') });
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error && error.message ? error.message : 'Could not open settings.' };
  }
}

// Runs the page-world bridge in the YouTube Music tab. The bridge reads row.data,
// which an isolated content script cannot see, then posts plain JSON back to it.
async function handleInjectBridge(message, sender) {
  const tab = sender && sender.tab;
  if (!tab || typeof tab.id !== 'number') return { ok: false, error: 'No active tab.' };
  let url = tab.url || '';
  if (!url && chrome.tabs && chrome.tabs.get) {
    try {
      const current = await chrome.tabs.get(tab.id);
      url = current && current.url ? current.url : '';
    } catch (error) {}
  }
  if (url && !/^https:\/\/music\.youtube\.com\//i.test(url)) {
    return { ok: false, error: 'This is not a YouTube Music tab.' };
  }
  try {
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      world: 'MAIN',
      files: ['ytm-parser.js', 'page-bridge.js']
    });
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error && error.message ? error.message : 'Could not start the page bridge.' };
  }
}

const LIKED_CATALOG_KEY = 'likedCatalog';
const LIKED_JOB_KEY = 'likedCatalogJob';
const LIKED_PUSH_KEY = 'likedPushJob';
const LIKED_SYNC_ENABLED_KEY = 'likedSyncEnabled';
const LIKED_SYNC_STATE_KEY = 'likedSyncState';
const LIKED_PLAYLIST_URL = 'https://music.youtube.com/playlist?list=LM';
const LIKED_CATALOG_SORT = 'Oldest first';
const LIKE_PUSH_STALE_MS = 2 * 60 * 1000;
const SYNC_QUEUE_HOLD_MS = 10 * 60 * 1000;

function isMusicTab(tab) {
  return !!(tab && typeof tab.url === 'string' && /^https:\/\/music\.youtube\.com\//i.test(tab.url));
}

function isLikedUrl(url) {
  try {
    const parsed = new URL(String(url || ''));
    return parsed.hostname === 'music.youtube.com' && parsed.pathname === '/playlist' &&
      parsed.searchParams.get('list') === 'LM';
  } catch (error) {
    return false;
  }
}

async function findMusicTab() {
  let tabs = [];
  try {
    tabs = await chrome.tabs.query({});
  } catch (error) {
    tabs = [];
  }
  const music = tabs.filter(isMusicTab);
  return music.find(function (tab) { return tab.active; }) || music[0] || null;
}

function normalizeCatalogSong(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const key = String(raw.key || '').trim();
  const title = String(raw.title || '').trim().slice(0, 300);
  if (!key || !title) return null;
  return {
    key: key,
    videoId: String(raw.videoId || '').trim(),
    title: title,
    artist: String(raw.artist || '').trim().slice(0, 200),
    album: String(raw.album || '').trim().slice(0, 200),
    duration: Number(raw.duration) || 0,
    kind: raw.kind === 'video' ? 'video' : 'song',
    file: typeof raw.file === 'string' ? raw.file : '',
    downtifyChecked: !!raw.downtifyChecked
  };
}

function normalizeLikedCatalog(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.songs)) return null;
  const songs = raw.songs.map(normalizeCatalogSong).filter(Boolean);
  if (!songs.length) return null;
  return {
    version: 2,
    source: raw.source || 'liked',
    sort: typeof raw.sort === 'string' ? raw.sort : '',
    listedCount: Number(raw.listedCount) || songs.length,
    count: Number(raw.count) || songs.length,
    updatedAt: Number(raw.updatedAt) || 0,
    downtifyCheckedAt: Number(raw.downtifyCheckedAt) || 0,
    matchedCount: songs.filter(function (song) { return !!song.file; }).length,
    songs: songs
  };
}

async function lookupLibraryFiles(settings, songs) {
  const results = {};
  for (let start = 0; start < songs.length; start += 200) {
    const chunk = songs.slice(start, start + 200);
    const rawList = chunk.map(function (song) { return api.buildLookupSong(song, false); });
    const rawResponse = await api.lookupLibrary(settings.serverUrl, settings.token, rawList);
    collectMatches(rawResponse, chunk, results, '');
    const missing = chunk.filter(function (song) { return !results[song.key]; });
    const variants = missing.filter(function (song) {
      const raw = api.buildLookupSong(song, false);
      const cleaned = api.buildLookupSong(song, true);
      return raw.name !== cleaned.name || raw.artist !== cleaned.artist;
    });
    if (variants.length) {
      const cleanedList = variants.map(function (song) { return api.buildLookupSong(song, true); });
      const cleanedResponse = await api.lookupLibrary(settings.serverUrl, settings.token, cleanedList);
      collectMatches(cleanedResponse, variants, results, 'cleaned_');
    }
  }
  for (const song of songs) {
    if (!results[song.key]) results[song.key] = { state: 'missing', file: '', match: '' };
  }
  return results;
}

// Keeps every cataloged song and only adds the Downtify library path for the
// songs that exist in the library. Old catalogs are upgraded in place.
async function ensureLikedCatalog(settings, options) {
  const data = await chrome.storage.local.get(LIKED_CATALOG_KEY);
  const raw = data && data[LIKED_CATALOG_KEY];
  const catalog = normalizeLikedCatalog(raw);
  if (!catalog) return null;
  const wasOld = Number(raw.version || 1) < 2 || !Number(raw.downtifyCheckedAt);
  const refreshUnmatched = !!(options && options.refreshUnmatched);
  const targets = catalog.songs.filter(function (song) {
    return !song.downtifyChecked || (refreshUnmatched && !song.file);
  });
  if (targets.length || wasOld) {
    if (targets.length) {
      const results = await lookupLibraryFiles(settings, targets);
      for (const song of targets) {
        const result = results[song.key];
        if (result && result.state === 'owned') {
          if (result.file) song.file = result.file;
        } else if (!song.file) {
          song.file = '';
        }
        song.downtifyChecked = true;
      }
    }
    catalog.downtifyCheckedAt = Date.now();
    catalog.matchedCount = catalog.songs.filter(function (song) { return !!song.file; }).length;
    await chrome.storage.local.set({ [LIKED_CATALOG_KEY]: catalog });
  }
  return catalog;
}

async function handleGetLikedCatalog() {
  const data = await chrome.storage.local.get([
    LIKED_CATALOG_KEY, LIKED_JOB_KEY, LIKED_PUSH_KEY,
    LIKED_SYNC_ENABLED_KEY, LIKED_SYNC_STATE_KEY, 'likedSyncBlocked'
  ]);
  const catalog = normalizeLikedCatalog(data && data[LIKED_CATALOG_KEY]);
  const songs = catalog ? catalog.songs : [];
  const job = data && data[LIKED_JOB_KEY] && typeof data[LIKED_JOB_KEY] === 'object'
    ? data[LIKED_JOB_KEY] : null;
  const pushJob = data && data[LIKED_PUSH_KEY] && typeof data[LIKED_PUSH_KEY] === 'object'
    ? data[LIKED_PUSH_KEY] : null;
  const syncState = data && data[LIKED_SYNC_STATE_KEY] && typeof data[LIKED_SYNC_STATE_KEY] === 'object'
    ? data[LIKED_SYNC_STATE_KEY] : null;
  return {
    ok: true,
    hasCatalog: !!catalog,
    count: catalog ? songs.length : 0,
    matchedCount: catalog ? songs.filter(function (song) { return !!song.file; }).length : 0,
    indexed: !!(catalog && catalog.downtifyCheckedAt),
    updatedAt: catalog ? catalog.updatedAt : 0,
    sort: catalog ? catalog.sort : '',
    job: job,
    pushJob: pushJob,
    syncEnabled: !!(data && data[LIKED_SYNC_ENABLED_KEY]),
    syncState: syncState,
    syncBlocked: data && typeof data.likedSyncBlocked === 'string' ? data.likedSyncBlocked : ''
  };
}

async function handleMatchLikedCatalog(message) {
  const settings = await getSettings();
  if (!settings.token) {
    return { ok: false, code: 'not_signed_in', error: 'Sign in to Downtify first.' };
  }
  try {
    const catalog = await ensureLikedCatalog(settings, {
      refreshUnmatched: !(message && message.onlyUnchecked)
    });
    if (!catalog) return { ok: false, error: 'No liked songs cataloged yet.' };
    return {
      ok: true,
      total: catalog.songs.length,
      matched: catalog.songs.filter(function (song) { return !!song.file; }).length,
      unmatched: catalog.songs.filter(function (song) { return !song.file; }).length
    };
  } catch (error) {
    const authFail = await authFailureResponse(error);
    if (authFail) return authFail;
    return { ok: false, error: error && error.message ? error.message : 'Could not check the Downtify library.' };
  }
}

// Likes may need the browser session cookie on some Downtify servers. Try the
// device token first, then repeat the call with the saved browser session.
async function likesApiCall(settings, call) {
  try {
    return await call(false);
  } catch (error) {
    if (!(error instanceof api.ApiError && error.status === 403 &&
      /signed-in browser/i.test(error.message || ''))) {
      throw error;
    }
    await ensureSessionOriginRule(settings.serverUrl);
    return await call(true);
  }
}

async function savePushJob(job) {
  job.updatedAt = Date.now();
  await chrome.storage.local.set({ [LIKED_PUSH_KEY]: job });
}

async function runLikePushLoop(job) {
  try {
    const settings = await getSettings();
    if (!settings.token) throw new Error('Sign in to Downtify first.');
    job.phase = 'matching';
    await savePushJob(job);
    const catalog = await ensureLikedCatalog(settings, { refreshUnmatched: true });
    if (!catalog) throw new Error('No liked songs cataloged yet.');
    const files = catalog.songs
      .filter(function (song) { return !!song.file; })
      .map(function (song) { return song.file; });
    job.total = files.length;
    job.matched = files.length;
    if (!files.length) throw new Error('No cataloged songs are in your Downtify library yet.');
    await savePushJob(job);
    if (job.mode === 'overwrite') {
      job.phase = 'clearing';
      await savePushJob(job);
      await likesApiCall(settings, function (useSession) {
        return api.clearLikes(settings.serverUrl, settings.token, undefined, useSession);
      });
    }
    job.phase = 'liking';
    job.processed = 0;
    job.liked = 0;
    job.failed = 0;
    await savePushJob(job);
    for (let i = 0; i < files.length; i++) {
      try {
        await likesApiCall(settings, function (useSession) {
          return api.setLike(settings.serverUrl, settings.token, files[i], true, undefined, useSession);
        });
        job.liked++;
      } catch (error) {
        if (error instanceof api.ApiError && error.status === 401) throw error;
        job.failed++;
        if (!job.error) job.error = error && error.message ? error.message : 'Some likes failed.';
      }
      job.processed = i + 1;
      if (i % 5 === 4 || i === files.length - 1) await savePushJob(job);
    }
    job.status = 'done';
    job.phase = 'done';
    job.finishedAt = Date.now();
    await savePushJob(job);
  } catch (error) {
    const authFail = await authFailureResponse(error);
    job.status = 'error';
    job.phase = 'error';
    job.error = authFail
      ? authFail.error
      : (error && error.message ? error.message : 'Could not push likes to Downtify.');
    await savePushJob(job);
  }
}

async function handleStartLikePush(message) {
  const settings = await getSettings();
  if (!settings.token) {
    return { ok: false, code: 'not_signed_in', error: 'Sign in to Downtify first.' };
  }
  const data = await chrome.storage.local.get([LIKED_PUSH_KEY, LIKED_CATALOG_KEY]);
  if (!data || !data[LIKED_CATALOG_KEY]) {
    return { ok: false, error: 'Catalog your liked songs first.' };
  }
  const prev = data[LIKED_PUSH_KEY];
  if (prev && prev.status === 'running' && (Date.now() - (Number(prev.updatedAt) || 0)) < LIKE_PUSH_STALE_MS) {
    return { ok: false, error: 'A like push is already running.' };
  }
  const now = Date.now();
  const job = {
    id: 'push-' + now + '-' + Math.random().toString(36).slice(2, 8),
    status: 'running',
    mode: message && message.mode === 'overwrite' ? 'overwrite' : 'append',
    phase: 'preparing',
    total: 0,
    matched: 0,
    processed: 0,
    liked: 0,
    failed: 0,
    error: '',
    startedAt: now,
    updatedAt: now
  };
  await chrome.storage.local.set({ [LIKED_PUSH_KEY]: job });
  runLikePushLoop(job);
  return { ok: true, job: job };
}

async function handleSyncLikes(message) {
  const data = await chrome.storage.local.get([LIKED_SYNC_ENABLED_KEY, LIKED_SYNC_STATE_KEY]);
  if (!data || !data[LIKED_SYNC_ENABLED_KEY]) {
    return { ok: true, disabled: true, total: 0, waiting: false };
  }
  const settings = await getSettings();
  if (!settings.token) {
    return { ok: false, code: 'not_signed_in', error: 'Sign in to Downtify first.' };
  }
  const pageSongs = normalizeIncomingSongs(message && message.songs).slice(0, 2000);
  if (!pageSongs.length) return { ok: true, total: 0, waiting: false, added: 0, already: 0 };
  // The page is normally Newest first. Reverse it so songs are liked from
  // oldest to newest, which keeps Downtify's newest-liked-first list in step.
  const ordered = pageSongs.slice().reverse();
  try {
    const results = await lookupLibraryFiles(settings, ordered);
    const now = Date.now();
    const prevState = data[LIKED_SYNC_STATE_KEY] && typeof data[LIKED_SYNC_STATE_KEY] === 'object'
      ? data[LIKED_SYNC_STATE_KEY] : {};
    const queued = Object.assign({}, prevState.queued && typeof prevState.queued === 'object' ? prevState.queued : {});
    for (const key of Object.keys(queued)) {
      if (now - (Number(queued[key]) || 0) > SYNC_QUEUE_HOLD_MS) delete queued[key];
    }
    let queuedNow = 0;
    let queueFailed = 0;
    const downloads = [];
    for (const song of ordered) {
      const result = results[song.key];
      if (result && result.state === 'owned') continue;
      if (queued[song.key]) continue;
      try {
        const download = await downloadOneSong(settings, song);
        if (download && download.ok) {
          queued[song.key] = now;
          queuedNow++;
          if (download.state === 'owned') {
            results[song.key] = { state: 'owned', file: download.file || '', match: 'already_in_library' };
            downloads.push({ key: song.key, state: 'owned', file: download.file || '' });
          } else {
            downloads.push({ key: song.key, state: 'queued', jobId: download.jobId || '' });
          }
        } else {
          queueFailed++;
        }
      } catch (error) {
        if (error instanceof api.ApiError && error.status === 401) throw error;
        queueFailed++;
      }
    }
    const missing = ordered.filter(function (song) {
      const result = results[song.key];
      return !(result && result.state === 'owned');
    });
    if (missing.length) {
      const state = {
        status: 'waiting',
        total: ordered.length,
        ready: ordered.length - missing.length,
        missing: missing.length,
        queued: queuedNow,
        queueFailed: queueFailed,
        updatedAt: now,
        queued: queued
      };
      await chrome.storage.local.set({ [LIKED_SYNC_STATE_KEY]: state });
      return {
        ok: true,
        total: ordered.length,
        waiting: true,
        ready: state.ready,
        missing: missing.length,
        queued: queuedNow,
        downloads: downloads
      };
    }
    const likes = await likesApiCall(settings, function (useSession) {
      return api.fetchLikes(settings.serverUrl, settings.token, undefined, useSession);
    });
    const likedSet = new Set(Array.isArray(likes && likes.files) ? likes.files : []);
    let added = 0;
    let already = 0;
    let failed = 0;
    let firstError = '';
    for (const song of ordered) {
      const result = results[song.key];
      const file = result && result.file ? result.file : '';
      if (!file) continue;
      if (likedSet.has(file)) {
        already++;
        continue;
      }
      try {
        await likesApiCall(settings, function (useSession) {
          return api.setLike(settings.serverUrl, settings.token, file, true, undefined, useSession);
        });
        likedSet.add(file);
        added++;
      } catch (error) {
        if (error instanceof api.ApiError && error.status === 401) throw error;
        failed++;
        if (!firstError) firstError = error && error.message ? error.message : 'Could not like a song.';
      }
    }
    const state = {
      status: failed ? 'error' : 'done',
      total: ordered.length,
      ready: ordered.length,
      missing: 0,
      added: added,
      already: already,
      failed: failed,
      error: firstError,
      updatedAt: Date.now()
    };
    await chrome.storage.local.set({ [LIKED_SYNC_STATE_KEY]: state });
    return {
      ok: true,
      total: ordered.length,
      waiting: false,
      added: added,
      already: already,
      failed: failed,
      error: firstError,
      downloads: downloads
    };
  } catch (error) {
    const authFail = await authFailureResponse(error);
    const messageText = authFail
      ? authFail.error
      : (error && error.message ? error.message : 'Could not sync likes.');
    await chrome.storage.local.set({
      [LIKED_SYNC_STATE_KEY]: { status: 'error', error: messageText, updatedAt: Date.now() }
    });
    if (authFail) return authFail;
    return { ok: false, error: messageText };
  }
}

async function handleStartLikedCatalog() {
  const now = Date.now();
  const job = {
    id: 'liked-' + now + '-' + Math.random().toString(36).slice(2, 8),
    status: 'running',
    stage: 'starting',
    loaded: 0,
    total: 0,
    sortTarget: LIKED_CATALOG_SORT,
    sortAttempts: 0,
    startedAt: now,
    updatedAt: now,
    error: ''
  };
  await chrome.storage.local.set({ [LIKED_JOB_KEY]: job });
  let tab = null;
  try { tab = await findMusicTab(); } catch (error) { tab = null; }
  if (!tab) {
    try {
      await chrome.tabs.create({ url: LIKED_PLAYLIST_URL, active: true });
      return { ok: true, job: job, openedTab: true };
    } catch (error) {
      return { ok: false, error: error && error.message ? error.message : 'Could not open YouTube Music.' };
    }
  }
  if (!isLikedUrl(tab.url)) {
    try {
      await chrome.tabs.update(tab.id, { url: LIKED_PLAYLIST_URL, active: true });
      return { ok: true, job: job, navigated: true };
    } catch (error) {
      return { ok: false, error: error && error.message ? error.message : 'Could not open Liked Music.' };
    }
  }
  let started = false;
  try {
    const response = await chrome.tabs.sendMessage(tab.id, { type: 'startLikedCatalog' });
    started = !!(response && response.ok);
  } catch (error) {
    started = false;
  }
  if (!started) {
    try {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: ['ytm-parser.js', 'content.js']
      });
      started = true;
    } catch (error) {}
  }
  if (!started) {
    return { ok: false, error: 'Could not start the extension on the YouTube Music tab. Reload the page and try again.' };
  }
  return { ok: true, job: job };
}

const HANDLERS = {
  getConfig: async function () { return configResponse(await getSettings()); },
  getLikedCatalog: handleGetLikedCatalog,
  startLikedCatalog: handleStartLikedCatalog,
  matchLikedCatalog: handleMatchLikedCatalog,
  startLikePush: handleStartLikePush,
  syncLikes: handleSyncLikes,
  login: handleLogin,
  logout: handleLogout,
  verify: handleVerify,
  getCache: handleGetCache,
  matchSongs: handleMatchSongs,
  downloadSong: handleDownloadSong,
  checkDownloadUrl: handleCheckDownloadUrl,
  downloadUrl: handleDownloadUrl,
  downloadSongs: handleDownloadSongs,
  checkQueue: handleCheckQueue,
  getQueueSnapshot: handleGetQueueSnapshot,
  markGroupChecked: handleMarkGroupChecked,
  getMonitors: handleGetMonitors,
  addMonitor: handleAddMonitor,
  openOptions: handleOpenOptions,
  injectBridge: handleInjectBridge
};

chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
  if (!message || typeof message !== 'object') return false;
  const handler = HANDLERS[message.type];
  if (!handler) return false;
  Promise.resolve()
    .then(function () { return handler(message, sender); })
    .then(function (result) { sendResponse(result); })
    .catch(function (error) {
      sendResponse({ ok: false, error: error && error.message ? error.message : 'Unexpected extension error.' });
    });
  return true;
});
