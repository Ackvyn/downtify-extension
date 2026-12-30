/*
 * Isolated-world content script.
 *  - builds the Downtify panel and inline song buttons
 *  - receives song rows from page-bridge.js (MAIN world) through window.postMessage
 *  - asks the background worker to check the library and queue downloads
 */
(function () {
  'use strict';
  if (window.__dtymContentLoaded) return;
  window.__dtymContentLoaded = true;
  if (location.hostname !== 'music.youtube.com') return;

  const parser = globalThis.DTYMParser;
  if (!parser) return;

  const PAGE_CHANNEL = 'dtym-page-v1';
  const CONTENT_CHANNEL = 'dtym-content-v1';
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const PENDING_JOB_MAX_MS = 12 * 60 * 60 * 1000;
  const nonce = (typeof crypto !== 'undefined' && crypto.randomUUID)
    ? crypto.randomUUID()
    : ('dtym-' + Date.now() + '-' + Math.random().toString(36).slice(2));
  const LIKED_PLAYLIST_URL = 'https://music.youtube.com/playlist?list=LM';
  const LIKED_CATALOG_SORT = 'Oldest first';
  const LIKED_CATALOG_KEY = 'likedCatalog';
  const LIKED_JOB_KEY = 'likedCatalogJob';
  const LIKED_SYNC_ENABLED_KEY = 'likedSyncEnabled';
  const JOB_STALE_MS = 2 * 60 * 1000;

  const ICONS = {
    check: ['M9 16.2 4.8 12l-1.4 1.4L9 19 21 7l-1.4-1.4z'],
    download: ['M11 3h2v10.17l3.59-3.58L18 11l-6 6-6-6 1.41-1.41L11 13.17V3z', 'M5 20h14v-2H5v2z'],
    lock: ['M12 2a5 5 0 0 0-5 5v3H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2h-1V7a5 5 0 0 0-5-5zm-3 8V7a3 3 0 1 1 6 0v3H9zm3 3a2 2 0 0 1 1 3.73V18h-2v-1.27A2 2 0 0 1 12 13z'],
    clock: ['M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm1 10.6V6h-2v7.4l5.2 3.1 1-1.7-4.2-2.2z'],
    retry: ['M17.65 6.35A7.95 7.95 0 0 0 12 4V1L7 6l5 5V7a5 5 0 1 1-4.9 6H5.1a7 7 0 1 0 12.55-6.65z'],
    spinner: ['M12 2a10 10 0 0 1 10 10h-2a8 8 0 0 0-8-8V2z']
  };

  const PANEL_CSS = [
    ':host { all: initial; position: fixed; left: 16px; bottom: 86px; z-index: 90; font-family: Roboto, Arial, sans-serif; color: #f1f3f4; }',
    '*, *::before, *::after { box-sizing: border-box; }',
    '.panel { width: 268px; background: rgba(24, 24, 27, 0.96); border: 1px solid rgba(255,255,255,0.14); border-radius: 14px; box-shadow: 0 8px 28px rgba(0,0,0,0.45); padding: 10px 12px; backdrop-filter: blur(8px); }',
    '.panel.collapsed { width: auto; padding: 8px; }',
    '.head { display: flex; align-items: center; gap: 9px; }',
    '.logo { width: 28px; height: 28px; border-radius: 50%; object-fit: contain; display: block; flex: none; }',
    '.titles { flex: 1; min-width: 0; }',
    '.title { font-size: 13px; font-weight: 700; line-height: 1.2; }',
    '.summary { font-size: 12px; color: #c4c7c5; line-height: 1.35; margin-top: 2px; }',
    '.dot { width: 8px; height: 8px; border-radius: 50%; background: #9aa0a6; flex: none; }',
    '.dot[data-status="ok"] { background: #34a853; }',
    '.dot[data-status="busy"] { background: #fbbc04; }',
    '.dot[data-status="error"] { background: #ea4335; }',
    '.collapse { appearance: none; background: transparent; border: 0; color: #e8eaed; font-size: 18px; line-height: 1; width: 24px; height: 24px; border-radius: 6px; cursor: pointer; flex: none; padding: 0; }',
    '.collapse:hover { background: rgba(255,255,255,0.10); }',
    '.body { margin-top: 8px; }',
    '.panel.collapsed .titles, .panel.collapsed .body { display: none; }',
    '.panel.collapsed .head { gap: 6px; }',
    '.note { font-size: 12px; line-height: 1.4; color: #f6aea9; margin: 2px 0 8px; overflow-wrap: anywhere; }',
    '.note.note-info { color: #cfd4da; }',
    '.actions { display: flex; gap: 6px; flex-wrap: wrap; }',
    '.btn { appearance: none; border: 1px solid rgba(255,255,255,0.2); background: rgba(255,255,255,0.06); color: #f1f3f4; font: inherit; font-size: 12px; font-weight: 600; border-radius: 8px; padding: 6px 10px; cursor: pointer; }',
    '.btn:hover { background: rgba(255,255,255,0.12); }',
    '.btn.primary { background: #3ea6ff; border-color: #3ea6ff; color: #06121f; }',
    '.btn.primary:hover { background: #65b8ff; }',
    '.btn.wide { flex: 1 1 100%; }',
    '.btn:disabled { opacity: 0.55; cursor: default; }',
    '.btn.monitor-on { border-color: #1ad35d; color: #1ad35d; background: rgba(26, 211, 93, 0.12); }',
    '.btn.monitor-watched { border-color: rgba(255,255,255,0.16); color: #9aa0a6; background: rgba(255,255,255,0.04); opacity: 0.8; }',
    '.monitor-options { margin: 8px 0 2px; padding: 8px; border: 1px solid rgba(255,255,255,0.12); border-radius: 8px; background: rgba(255,255,255,0.04); }',
    '.monitor-options[hidden] { display: none !important; }',
    '.monitor-options-title { font-size: 12px; font-weight: 700; margin-bottom: 2px; }',
    '.monitor-check { display: flex; align-items: flex-start; gap: 6px; font-size: 12px; line-height: 1.3; margin: 5px 0; cursor: pointer; }',
    '.monitor-check input { margin: 2px 0 0; accent-color: #3ea6ff; flex: none; }',
    '.monitor-help { font-size: 11px; color: #bdc1c6; line-height: 1.3; margin: 0 0 4px 20px; }',
    '.monitor-types-label { margin-left: 0; margin-top: 4px; color: #e8eaed; }',
    '.monitor-types { display: flex; gap: 8px; flex-wrap: wrap; margin: 2px 0; }',
    '.monitor-type { display: inline-flex; align-items: center; gap: 3px; font-size: 12px; cursor: pointer; }',
    '.monitor-type input { margin: 0; accent-color: #3ea6ff; }',
    '.monitor-options .actions { margin-top: 6px; }',
    '.monitor-options-error { font-size: 11px; color: #f6aea9; line-height: 1.3; margin-top: 4px; overflow-wrap: anywhere; }',
    '.monitor-options-error[hidden] { display: none !important; }',
    '.btn:focus-visible, .collapse:focus-visible { outline: 2px solid #8ab4f8; outline-offset: 2px; }',
    '.btn[hidden] { display: none !important; }'
  ].join('\n');

  let config = { signedIn: false, serverUrl: '', username: '', role: '', serverName: '' };
  let configLoaded = false;
  let lastError = '';
  let panelCollapsed = true;
  let panel = null;
  let guideObserver = null;
  let observedGuide = null;

  const songsByKey = new Map();
  const states = new Map();
  const cacheByKey = new Map();
  const rowInfo = new WeakMap();
  const buttonsByKey = new Map();
  const hoverButtonsByKey = new Map();
  const requested = new Set();
  const lookupBuffer = new Map();
  let lookupTimer = null;
  let matchEpoch = 0;
  let cacheOwnedTtlMs = 7 * 24 * 60 * 60 * 1000;
  let pendingSyncTimer = null;
  let menuActionLockedAt = 0;

  let selectBarEl = null;
  let selectDialogEl = null;
  let selectBtnEl = null;
  let selectRun = null;
  let selectNotice = null;
  let selectNoticeTimer = null;

  let bridgeResponded = false;
  let fallbackTimer = null;
  let scanTimer = null;
  let observer = null;
  let lastHref = location.href;

  let queueTimer = null;
  let queueSyncRunning = false;
  let refreshTimer = null;

  let bulk = null;
  let bulkNote = '';
  let bulkNoteIsError = false;
  let likedCatalogRun = null;
  let likedSyncRunning = false;
  let likedSyncTimer = null;
  let likedSyncBlockedLabel = '';
  let likedSyncBlockedWritten = false;
  let likedSyncSortCheckedAt = 0;
  let panelUpdateQueued = false;
  let panelStatsScheduled = false;
  let panelStatsToken = 0;
  let panelStats = { visibleCount: 0, owned: 0, missing: 0, checking: 0, rechecking: 0, active: 0, errors: 0 };
  let syncRowsToken = 0;
  let monitorState = { pageKey: '', storageKey: '', enabled: false };
  let monitorAutoRan = '';
  let monitorAutoTimer = null;
  let monitorCheckToken = 0;
  let apiMonitors = { scope: '', loaded: false, loading: false, watches: [] };
  let apiMonitorsSeq = 0;
  let monitorSubmitSeq = 0;
  let monitorSubmitting = false;
  let monitorOptionsOpen = false;
  let monitorOptionsError = '';
  let monitorOptionNewOnly = false;
  let monitorOptionTypes = { album: true, single: true, ep: true };
  const monitorAliasKeys = new Set();
  let handleChannelCache = { key: '', channelId: '', checkedAt: 0 };

  function sleep(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  function nowMs() {
    return (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
  }

  // Run work when the browser is idle so large lists never hold the main
  // thread while the page paints or scrolls.
  function scheduleIdle(fn, timeout) {
    if (typeof requestIdleCallback === 'function') {
      try {
        requestIdleCallback(function () { fn(); }, { timeout: typeof timeout === 'number' ? timeout : 150 });
        return;
      } catch (err) {}
    }
    setTimeout(fn, 0);
  }

  function pageScanPaused() {
    return bulkIsBusy() || !!likedCatalogRun;
  }

  function sendMessage(message) {
    return new Promise(function (resolve) {
      try {
        chrome.runtime.sendMessage(message, function (response) {
          const err = chrome.runtime.lastError;
          if (err) resolve({ ok: false, error: err.message || 'Extension connection error.' });
          else resolve(response || { ok: false, error: 'No response from the extension.' });
        });
      } catch (err) {
        resolve({ ok: false, error: err && err.message ? err.message : 'Extension connection error.' });
      }
    });
  }

  function makeEl(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined) el.textContent = text;
    return el;
  }

  function makeIcon(name) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', '14');
    svg.setAttribute('height', '14');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    if (name === 'spinner') svg.setAttribute('class', 'dtym-spin');
    const paths = ICONS[name] || [];
    for (const d of paths) {
      const path = document.createElementNS(SVG_NS, 'path');
      path.setAttribute('d', d);
      path.setAttribute('fill', 'currentColor');
      svg.appendChild(path);
    }
    return svg;
  }

  function openOptions() {
    sendMessage({ type: 'openOptions' });
  }

  function formatCount(value) {
    const number = Math.max(0, Math.round(Number(value) || 0));
    return String(number).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  }

  function isElementVisible(el) {
    if (!el || !el.isConnected) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    if (el.closest && el.closest('[aria-hidden="true"], [hidden]')) return false;
    return true;
  }

  function isArtistBrowseDom() {
    // pageType is a page-world property, so the content script cannot read it
    // in the real extension. Detect artist pages from their visible DOM instead.
    try {
      const browse = document.querySelector('ytmusic-browse-response');
      const root = browse || document;
      const subscribe = root.querySelector('ytmusic-subscribe-button-renderer');
      if (subscribe && isElementVisible(subscribe)) return true;
      const header = root.querySelector('ytmusic-immersive-header-renderer');
      if (header && isElementVisible(header) && /monthly audience|\bsubscribers?\b/i.test(header.innerText || '')) return true;
      if (browse && isElementVisible(browse) && /\bmonthly audience\b/i.test((browse.innerText || '').slice(0, 2000))) return true;
    } catch (err) {}
    return false;
  }

  function canonicalArtistInfo() {
    const out = { handle: '', channelId: '' };
    try {
      const link = document.querySelector('link[rel="canonical"]');
      const href = link && link.href ? link.href : '';
      if (!href) return out;
      const url = new URL(href);
      if (url.hostname !== 'music.youtube.com') return out;
      const segment = url.pathname.split('/')[1] || '';
      if (segment.charAt(0) === '@' && segment.length > 1) {
        out.handle = safeDecode(segment.slice(1));
      } else {
        const match = url.pathname.match(/^\/channel\/(UC[A-Za-z0-9_-]+)/);
        if (match) out.channelId = match[1];
      }
    } catch (err) {}
    return out;
  }

  function currentPageInfo() {
    let url;
    try {
      url = new URL(location.href);
    } catch (err) {
      return { kind: 'none', key: '' };
    }
    if (url.hostname !== 'music.youtube.com') return { kind: 'none', key: '' };
    const path = url.pathname;
    if (path === '/playlist') {
      const listId = url.searchParams.get('list') || '';
      if (listId) {
        return {
          kind: 'playlist',
          listId: listId,
          key: 'playlist:' + listId,
          monitorUrl: 'https://music.youtube.com/playlist?list=' + listId
        };
      }
    }
    // Artist pages now often use a handle URL such as /@artistname.
    if (path.indexOf('/@') === 0) {
      const segment = path.split('/')[1] || '';
      const handle = segment.slice(1);
      return {
        kind: 'artist',
        key: 'artist:' + path,
        handle: handle,
        channelId: channelIdForHandle(handle),
        monitorUrl: handle ? 'https://music.youtube.com/' + segment : ''
      };
    }
    if (path.indexOf('/channel/') === 0) {
      const match = path.match(/^\/channel\/(UC[A-Za-z0-9_-]+)/);
      const channelId = match ? match[1] : '';
      const canonical = canonicalArtistInfo();
      return {
        kind: 'artist',
        key: 'artist:' + path,
        handle: canonical.handle,
        channelId: channelId || canonical.channelId || '',
        monitorUrl: channelId ? 'https://music.youtube.com/channel/' + channelId : ''
      };
    }
    if (path.indexOf('/browse/') === 0 && isArtistBrowseDom()) {
      const canonical = canonicalArtistInfo();
      return {
        kind: 'artist',
        key: 'artist:' + path,
        handle: canonical.handle,
        channelId: canonical.channelId,
        monitorUrl: ''
      };
    }
    return { kind: 'none', key: '' };
  }

  function getVisiblePlaylistShelf(listId) {
    let shelves = [];
    try {
      shelves = document.querySelectorAll('ytmusic-playlist-shelf-renderer');
    } catch (err) {
      return null;
    }
    let fallback = null;
    for (const shelf of shelves) {
      if (!isElementVisible(shelf)) continue;
      const shelfListId = shelf.getAttribute('data-dtym-list-id') || '';
      if (listId && shelfListId === listId) return shelf;
      if (!fallback) fallback = shelf;
    }
    return fallback;
  }

  function playlistRowSelector() {
    return 'ytmusic-responsive-list-item-renderer, ytmusic-music-responsive-list-item-renderer';
  }

  function playlistLoadedRowCount(shelf) {
    if (!shelf) return 0;
    try {
      return shelf.querySelectorAll(playlistRowSelector()).length;
    } catch (err) {
      return 0;
    }
  }

  function playlistShelfMeta(shelf) {
    if (!shelf) return { known: false, hasContinuation: false, token: '' };
    const hasAttr = shelf.getAttribute('data-dtym-has-cont');
    const known = hasAttr === '1' || hasAttr === '0';
    return {
      known: known,
      hasContinuation: hasAttr === '1',
      token: shelf.getAttribute('data-dtym-cont-token') || ''
    };
  }

  function getPlaylistTotal() {
    let headers = [];
    try {
      headers = document.querySelectorAll('ytmusic-responsive-header-renderer, ytmusic-detail-header-renderer');
    } catch (err) {
      return 0;
    }
    for (const header of headers) {
      if (!isElementVisible(header)) continue;
      const text = header.innerText || header.textContent || '';
      const lines = text.split(/\n+/).map(function (line) { return line.trim(); }).filter(Boolean);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (line.length > 120) continue;
        const parts = line.split(/[•·]/).map(function (part) { return part.trim(); }).filter(Boolean);
        // Skip the title part so a title like "Top 100 Songs" is not read as the count.
        const start = i === 0 ? 1 : 0;
        for (let j = start; j < parts.length; j++) {
          const match = parts[j].match(/^(\d[\d,]*)\s+(songs?|tracks?)$/i);
          if (match) return Number(match[1].replace(/,/g, '')) || 0;
        }
      }
    }
    return 0;
  }

  function safeDecode(value) {
    try { return decodeURIComponent(String(value == null ? '' : value)); }
    catch (err) { return String(value == null ? '' : value); }
  }

  // A handle page still carries its channel id in the embedded page data.
  // Reading the script text works in the isolated content script world and
  // lets a watch added by channel URL match the same artist page.
  function channelIdForHandle(handle) {
    if (!handle) return '';
    const needle = ('/@' + safeDecode(handle)).toLowerCase();
    const cacheKey = location.pathname + '|' + needle;
    const now = Date.now();
    if (handleChannelCache.key === cacheKey) {
      if (handleChannelCache.channelId) return handleChannelCache.channelId;
      if (now - handleChannelCache.checkedAt < 1500) return '';
    }
    let found = '';
    let scripts = [];
    try { scripts = document.querySelectorAll('script'); } catch (err) { scripts = []; }
    const pattern = /["\\]*browseId["\\]*\s*[:]\s*["\\]*(UC[A-Za-z0-9_-]{10,})["\\]*[\s\S]{0,200}?["\\]*canonicalBaseUrl["\\]*\s*[:]\s*["\\]*([^"\\]+)["\\]*/g;
    for (const script of scripts) {
      const text = script.textContent || '';
      if (!text || text.length > 2000000) continue;
      if (text.toLowerCase().indexOf(needle) === -1) continue;
      pattern.lastIndex = 0;
      let match;
      while ((match = pattern.exec(text))) {
        const base = String(match[2] || '').replace(/\\+/g, '').replace(/^\/+/, '/').replace(/\/+$/, '').toLowerCase();
        if (base === needle) {
          found = match[1];
          break;
        }
      }
      if (found) break;
    }
    handleChannelCache = { key: cacheKey, channelId: found, checkedAt: now };
    return found;
  }

  function isLikedPlaylistId(listId) {
    const id = String(listId || '');
    return id === 'LM' || id === 'LL';
  }

  function isUnsupportedMonitorPlaylistId(listId) {
    const id = String(listId || '');
    if (!id) return true;
    if (id.indexOf('OLAK5uy_') === 0) return true; // Album audio playlist.
    if (id.indexOf('RD') === 0 && id.indexOf('RDCLAK5uy_') !== 0) return true; // Radio mix.
    return false;
  }

  function playlistHeaderElements() {
    try {
      return document.querySelectorAll(
        'ytmusic-responsive-header-renderer, ytmusic-detail-header-renderer, ' +
        'ytmusic-editable-playlist-detail-header-renderer, ytmusic-playlist-header-renderer'
      );
    } catch (err) {
      return [];
    }
  }

  function hasPlaylistHeaderInfo() {
    for (const header of playlistHeaderElements()) {
      if (!isElementVisible(header)) continue;
      let text = '';
      try { text = header.innerText || header.textContent || ''; } catch (err) { text = ''; }
      if (text.trim()) return true;
    }
    return false;
  }

  function isPrivateOrUnlistedPlaylistDom() {
    for (const header of playlistHeaderElements()) {
      if (!isElementVisible(header)) continue;
      let text = '';
      try { text = header.innerText || header.textContent || ''; } catch (err) { text = ''; }
      const lines = text.split(/\n+/).map(function (line) { return line.trim(); }).filter(Boolean);
      for (let i = 1; i < lines.length; i++) {
        const line = lines[i];
        if (line.length > 100) continue;
        const parts = line.split(/[•·]/).map(function (part) { return part.trim(); }).filter(Boolean);
        for (const part of parts) {
          const value = part.toLowerCase();
          if (value === 'private' || value === 'unlisted' ||
            value === 'private playlist' || value === 'unlisted playlist') {
            return true;
          }
        }
      }
      let badges = [];
      try {
        badges = header.querySelectorAll('ytmusic-badge, tp-yt-paper-badge, [class*="badge"], [class*="Badge"]');
      } catch (err) { badges = []; }
      for (const el of badges) {
        const value = [
          el.getAttribute && el.getAttribute('aria-label') || '',
          el.getAttribute && el.getAttribute('title') || '',
          el.textContent || ''
        ].join(' ').replace(/\s+/g, ' ').trim().toLowerCase();
        if (value && value.length <= 80 && /\b(private|unlisted)\b/.test(value)) return true;
      }
      let labeled = [];
      try { labeled = header.querySelectorAll('[aria-label]'); } catch (err) { labeled = []; }
      for (const el of labeled) {
        if (el.closest && el.closest('a, .title')) continue;
        const label = String(el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().toLowerCase();
        if (/^(private|unlisted)( playlist)?$/.test(label)) return true;
      }
    }
    return false;
  }

  function monitorModeFor(info) {
    if (!info || info.kind === 'none') return 'none';
    if (info.kind === 'playlist') {
      if (isLikedPlaylistId(info.listId)) return 'ext';
      if (isUnsupportedMonitorPlaylistId(info.listId)) return 'none';
      if (isPrivateOrUnlistedPlaylistDom()) return 'ext';
      return hasPlaylistHeaderInfo() ? 'api' : 'pending';
    }
    if (info.kind === 'artist') return info.monitorUrl ? 'api' : 'none';
    return 'none';
  }

  // Cache groups record when each page type was last checked. Song results
  // stay in one shared map, so a song on several pages is stored only once.
  function cacheGroupForPage(info) {
    const page = info || currentPageInfo();
    if (page && page.kind === 'playlist' && page.listId) {
      if (isLikedPlaylistId(page.listId)) return { key: 'liked', kind: 'liked' };
      return { key: ('playlist:' + page.listId).slice(0, 200), kind: 'playlist' };
    }
    if (page && page.kind === 'artist') {
      const handle = page.handle ? safeDecode(page.handle).trim().toLowerCase() : '';
      if (handle) return { key: ('artist:handle:' + handle).slice(0, 200), kind: 'artist' };
      if (page.channelId) return { key: ('artist:' + page.channelId).slice(0, 200), kind: 'artist' };
      const fallback = String(page.key || '').replace(/^artist:/, '');
      if (fallback) return { key: ('artist:' + fallback).slice(0, 200), kind: 'artist' };
      return { key: 'other', kind: 'other' };
    }
    return { key: 'other', kind: 'other' };
  }

  function watchUrlObject(watch) {
    if (!watch || !watch.url) return null;
    try { return new URL(watch.url); } catch (err) { return null; }
  }

  function watchMatchesPage(watch, info) {
    if (!watch || !info) return false;
    if (watch.kind && watch.kind !== info.kind) return false;
    if (watch.source && watch.source !== 'youtube_music') return false;
    if (info.kind === 'playlist') {
      const id = String(info.listId || '');
      if (!id) return false;
      if (String(watch.spotify_id || '') === id) return true;
      const url = watchUrlObject(watch);
      return !!(url && url.searchParams && url.searchParams.get('list') === id);
    }
    if (info.kind === 'artist') {
      if (info.channelId && String(watch.spotify_id || '') === info.channelId) return true;
      const url = watchUrlObject(watch);
      if (!url) return false;
      const path = url.pathname || '';
      if (info.channelId && path.indexOf('/channel/') === 0) {
        const match = path.match(/^\/channel\/(UC[A-Za-z0-9_-]+)/);
        if (match && match[1] === info.channelId) return true;
      }
      if (info.handle) {
        const segment = path.split('/')[1] || '';
        if (segment.indexOf('@') === 0 &&
          safeDecode(segment.slice(1)).toLowerCase() === safeDecode(info.handle).toLowerCase()) {
          return true;
        }
      }
      return false;
    }
    return false;
  }

  function findPageWatch(info) {
    if (!info) return null;
    for (const watch of apiMonitors.watches) {
      if (watchMatchesPage(watch, info)) return watch;
    }
    return null;
  }

  function monitorAliasKey(info) {
    return (config.serverUrl || '') + '|' + (config.username || '') + '|' + (info ? info.key : '');
  }

  function isPageMonitored(info) {
    if (!info || monitorModeFor(info) !== 'api') return false;
    if (monitorAliasKeys.has(monitorAliasKey(info))) return true;
    return !!findPageWatch(info);
  }

  function dedupeSongs(list) {
    const out = new Map();
    for (const raw of list || []) {
      const song = normalizeSong(raw);
      if (song && !out.has(song.key)) out.set(song.key, song);
    }
    return Array.from(out.values());
  }

  function collectPlaylistSongs(shelf) {
    if (!shelf) return [];
    let songs = [];
    try {
      songs = parser.parseRows(shelf);
    } catch (err) {
      songs = [];
    }
    return dedupeSongs(songs);
  }

  // Parse only rows that were added since the last pass. This keeps large
  // playlists fast when the loader checks a growing shelf after each scroll.
  function appendPlaylistSongs(shelf, songsByKey, fromIndex) {
    let rows = [];
    try {
      rows = shelf.querySelectorAll(playlistRowSelector());
    } catch (err) {
      rows = [];
    }
    for (let i = fromIndex; i < rows.length; i++) {
      const row = rows[i];
      let song = null;
      try { song = parser.parseRow(row); } catch (err) { song = null; }
      if (!song) continue;
      try {
        if (row.getAttribute('data-dtym-key') !== song.key) row.setAttribute('data-dtym-key', song.key);
      } catch (err) {}
      if (!songsByKey.has(song.key)) songsByKey.set(song.key, song);
    }
    return rows.length;
  }

  function collectArtistSongs() {
    const songs = [];
    let rows = [];
    try {
      rows = document.querySelectorAll(parser.ROW_SELECTOR);
    } catch (err) {
      rows = [];
    }
    for (const row of rows) {
      if (!isElementVisible(row)) continue;
      if (String(row.tagName || '').toUpperCase() === 'YTMUSIC-PLAYER-QUEUE-ITEM') continue;
      let song = null;
      try { song = parser.parseRow(row); } catch (err) { song = null; }
      if (!song) continue;
      try {
        if (row.getAttribute('data-dtym-key') !== song.key) row.setAttribute('data-dtym-key', song.key);
      } catch (err) {}
      songs.push(song);
    }
    return dedupeSongs(songs);
  }

  function collectPageSongs(info) {
    const pageInfo = info || currentPageInfo();
    if (pageInfo.kind === 'playlist') return collectPlaylistSongs(getVisiblePlaylistShelf(pageInfo.listId));
    if (pageInfo.kind === 'artist') return collectArtistSongs();
    return [];
  }

  function pageSongCountForButton(info) {
    if (!info || info.kind === 'none') return 0;
    if (info.kind === 'playlist') {
      const total = getPlaylistTotal();
      if (total > 0) return total;
      return playlistLoadedRowCount(getVisiblePlaylistShelf(info.listId));
    }
    return collectPageSongs(info).length;
  }

  function playlistKnownMissingCount(info) {
    if (!info || info.kind !== 'playlist' || !configLoaded || !config.signedIn) return null;
    const shelf = getVisiblePlaylistShelf(info.listId);
    if (!shelf) return null;
    let rows = [];
    try { rows = shelf.querySelectorAll(playlistRowSelector()); } catch (err) { return null; }
    if (!rows.length) return null;
    const total = getPlaylistTotal();
    const meta = playlistShelfMeta(shelf);
    const complete = (total > 0 && rows.length >= total) || (meta.known && !meta.hasContinuation);
    if (!complete) return null;
    const keys = new Set();
    for (const row of rows) {
      let key = row.getAttribute('data-dtym-key') || '';
      if (!key) {
        // A newly loaded row may not have been scanned yet. Unplayable rows
        // have no parsed song and are skipped.
        let song = null;
        try { song = parser.parseRow(row); } catch (err) { song = null; }
        if (song && song.key) key = song.key;
        else continue;
      }
      keys.add(key);
    }
    if (!keys.size) return null;
    let missing = 0;
    for (const key of keys) {
      const state = states.get(key);
      if (!state) return null;
      const status = state.status;
      if (status === 'missing' || status === 'error' || status === 'working') {
        missing++;
        continue;
      }
      if (status === 'owned' || status === 'queued' || status === 'downloading') continue;
      return null;
    }
    return missing;
  }

  function bulkIsBusy() {
    return !!(bulk && (bulk.phase === 'loading' || bulk.phase === 'checking' || bulk.phase === 'queueing'));
  }

  function downloadAllButtonLabel(info) {
    if (bulk && bulkIsBusy()) {
      if (bulk.phase === 'loading') {
        return bulk.total
          ? 'Loading ' + formatCount(bulk.loaded) + ' / ' + formatCount(bulk.total) + '…'
          : 'Loading songs… ' + formatCount(bulk.loaded);
      }
      if (bulk.phase === 'checking') {
        return 'Checking ' + formatCount(bulk.checked) + ' / ' + formatCount(bulk.checkTotal) + '…';
      }
      return 'Queueing ' + formatCount(bulk.processed) + ' / ' + formatCount(bulk.queueTotal) + '…';
    }
    const missing = playlistKnownMissingCount(info);
    return missing === null
      ? 'Download All Missing'
      : 'Download All Missing (' + formatCount(missing) + ')';
  }

  function setBulkNote(text, isError) {
    bulkNote = text || '';
    bulkNoteIsError = !!isError;
  }

  function localGet(key) {
    return new Promise(function (resolve) {
      try {
        chrome.storage.local.get(key, function (data) {
          const err = chrome.runtime.lastError;
          resolve(err ? {} : (data || {}));
        });
      } catch (err) {
        resolve({});
      }
    });
  }

  function localSet(obj) {
    return new Promise(function (resolve) {
      try {
        chrome.storage.local.set(obj, function () {
          const err = chrome.runtime.lastError;
          resolve(!err);
        });
      } catch (err) {
        resolve(false);
      }
    });
  }

  function localRemove(key) {
    return new Promise(function (resolve) {
      try {
        chrome.storage.local.remove(key, function () {
          const err = chrome.runtime.lastError;
          resolve(!err);
        });
      } catch (err) {
        resolve(false);
      }
    });
  }

  function monitorStorageKey(info) {
    return 'dtymMonitor:' + encodeURIComponent(config.serverUrl || '') + '|' +
      encodeURIComponent(config.username || '') + '|' + info.key;
  }

  function clearMonitorAutoTimer() {
    if (monitorAutoTimer) {
      clearTimeout(monitorAutoTimer);
      monitorAutoTimer = null;
    }
  }

  function monitorScopeKey() {
    return (config.serverUrl || '') + '|' + (config.username || '');
  }

  async function refreshMonitorState() {
    const info = currentPageInfo();
    const token = ++monitorCheckToken;
    clearMonitorAutoTimer();
    monitorOptionsOpen = false;
    monitorOptionsError = '';
    monitorSubmitSeq++;
    monitorSubmitting = false;
    if (info.kind === 'none' || !config.signedIn) {
      apiMonitorsSeq++;
      monitorState = { pageKey: info.key || '', storageKey: '', enabled: false };
      apiMonitors = { scope: '', loaded: false, loading: false, watches: [] };
      updatePanel();
      return;
    }
    const storageKey = monitorStorageKey(info);
    const data = await localGet(storageKey);
    if (token !== monitorCheckToken || currentPageInfo().key !== info.key) return;
    monitorState = { pageKey: info.key, storageKey: storageKey, enabled: !!(data && data[storageKey]) };
    const mode = monitorModeFor(info);
    if (mode === 'api' || mode === 'pending') {
      await loadApiMonitors(token);
      if (token !== monitorCheckToken || currentPageInfo().key !== info.key) return;
    } else {
      apiMonitorsSeq++;
      apiMonitors = { scope: monitorScopeKey(), loaded: false, loading: false, watches: [] };
    }
    updatePanel();
  }

  async function loadApiMonitors(checkToken) {
    const scope = monitorScopeKey();
    const seq = ++apiMonitorsSeq;
    const sameScope = apiMonitors.scope === scope;
    apiMonitors = {
      scope: scope,
      loaded: sameScope ? apiMonitors.loaded : false,
      loading: true,
      watches: sameScope ? apiMonitors.watches : []
    };
    updatePanel();
    const response = await sendMessage({ type: 'getMonitors' });
    if (seq !== apiMonitorsSeq) return;
    if (checkToken !== undefined && checkToken !== monitorCheckToken) return;
    if (!response || !response.ok) {
      apiMonitors = {
        scope: scope,
        loaded: false,
        loading: false,
        watches: [],
        error: response && response.error ? response.error : 'Could not load Downtify monitors.'
      };
      if (response && (response.code === 'unauthorized' || response.code === 'not_signed_in')) {
        handleSignedOut(response.error || 'Sign in to Downtify again.');
        return;
      }
      updatePanel();
      return;
    }
    apiMonitors = {
      scope: scope,
      loaded: true,
      loading: false,
      watches: Array.isArray(response.watches) ? response.watches : []
    };
    const aliasPrefix = scope + '|';
    for (const key of Array.from(monitorAliasKeys)) {
      if (key.indexOf(aliasPrefix) === 0) monitorAliasKeys.delete(key);
    }
    updatePanel();
  }

  function scheduleExtMonitorAutoRun(info) {
    if (!info || monitorModeFor(info) !== 'ext') return;
    if (!config.signedIn || bulkIsBusy()) return;
    if (!(monitorState.enabled && monitorState.pageKey === info.key)) return;
    if (monitorAutoRan === info.key || monitorAutoTimer) return;
    monitorAutoRan = info.key;
    const pageKey = info.key;
    monitorAutoTimer = setTimeout(function () {
      monitorAutoTimer = null;
      const current = currentPageInfo();
      if (current.key !== pageKey) return;
      if (!monitorState.enabled || monitorState.pageKey !== pageKey) return;
      if (monitorModeFor(current) !== 'ext' || !config.signedIn || bulkIsBusy()) return;
      runBulkDownload();
    }, 900);
  }

  async function toggleExtMonitor(info) {
    const storageKey = monitorStorageKey(info);
    const next = !(monitorState.enabled && monitorState.pageKey === info.key);
    if (next) {
      const saved = await localSet({
        [storageKey]: {
          enabled: true,
          addedAt: Date.now()
        }
      });
      if (!saved) {
        if (currentPageInfo().key === info.key) {
          setBulkNote('Could not turn on Monitor. Check browser storage permissions.', true);
          updatePanel();
        }
        return;
      }
    } else {
      const removed = await localRemove(storageKey);
      if (!removed) {
        if (currentPageInfo().key === info.key) {
          setBulkNote('Could not turn off Monitor. Check browser storage permissions.', true);
          updatePanel();
        }
        return;
      }
    }
    if (currentPageInfo().key !== info.key) return;
    monitorState = { pageKey: info.key, storageKey: storageKey, enabled: next };
    monitorAutoRan = next ? info.key : '';
    if (next) {
      setBulkNote('', false);
      updatePanel();
      runBulkDownload();
    } else {
      setBulkNote('Browser monitor stopped for this page.', false);
      updatePanel();
    }
  }

  async function startApiMonitor(info) {
    if (bulkIsBusy() || monitorSubmitting) return;
    const url = info && info.monitorUrl ? info.monitorUrl : '';
    if (!url) {
      setBulkNote('This page has no link that Downtify can monitor.', true);
      updatePanel();
      return;
    }
    const isArtist = info.kind === 'artist';
    const releaseTypes = isArtist
      ? ['album', 'single', 'ep'].filter(function (type) { return !!monitorOptionTypes[type]; })
      : [];
    if (isArtist && !releaseTypes.length) {
      monitorOptionsError = 'Choose at least one release type.';
      updatePanel();
      return;
    }
    const seq = ++monitorSubmitSeq;
    const pageKey = info.key;
    monitorSubmitting = true;
    monitorOptionsError = '';
    updatePanel();
    const message = {
      type: 'addMonitor',
      url: url,
      interval_minutes: 60
    };
    if (isArtist) {
      message.kind = 'artist';
      message.new_only = !!monitorOptionNewOnly;
      message.release_types = releaseTypes;
    }
    const response = await sendMessage(message);
    if (seq !== monitorSubmitSeq) return;
    monitorSubmitting = false;
    if (currentPageInfo().key !== pageKey) {
      updatePanel();
      return;
    }
    if (response && response.ok) {
      const watch = response.watch;
      if (watch) {
        const watches = apiMonitors.watches.filter(function (row) { return !(row && watch && row.id === watch.id); });
        watches.push(watch);
        apiMonitors = { scope: monitorScopeKey(), loaded: true, loading: false, watches: watches };
      }
      monitorOptionsOpen = false;
      let note;
      if (isArtist) {
        note = message.new_only
          ? 'Artist monitor added. Downtify will download new releases only.'
          : 'Artist monitor added. Downtify will download this artist now, then new releases.';
        const names = releaseTypes.map(function (type) {
          return type === 'ep' ? 'EPs' : type + 's';
        }).join(', ');
        note += ' Release types: ' + names + '.';
      } else {
        note = 'Playlist monitor added. Downtify will download all songs now, then new songs when added.';
      }
      setBulkNote(note, false);
      updatePanel();
      return;
    }
    if (response && response.code === 'already_monitored') {
      monitorAliasKeys.add(monitorAliasKey(info));
      monitorOptionsOpen = false;
      setBulkNote('This ' + info.kind + ' is already monitored in Downtify.', false);
      updatePanel();
      await loadApiMonitors();
      if (currentPageInfo().key === pageKey) updatePanel();
      return;
    }
    if (response && (response.code === 'unauthorized' || response.code === 'not_signed_in')) {
      handleSignedOut(response.error || 'Sign in to Downtify again.');
      return;
    }
    const error = response && response.error ? response.error : 'Could not start the monitor.';
    if (isArtist && monitorOptionsOpen) monitorOptionsError = error;
    else setBulkNote(error, true);
    updatePanel();
  }

  function onMonitorStartClick() {
    if (bulkIsBusy() || monitorSubmitting) return;
    const info = currentPageInfo();
    if (monitorModeFor(info) !== 'api' || info.kind !== 'artist') return;
    if (isPageMonitored(info)) return;
    startApiMonitor(info);
  }

  async function onMonitorClick() {
    if (bulkIsBusy() || monitorSubmitting) return;
    if (!config.signedIn) {
      openOptions();
      return;
    }
    const info = currentPageInfo();
    const mode = monitorModeFor(info);
    if (mode === 'none' || mode === 'pending') return;
    clearMonitorAutoTimer();
    if (mode === 'ext') {
      await toggleExtMonitor(info);
      return;
    }
    if (isPageMonitored(info)) return;
    if (info.kind === 'artist') {
      monitorOptionsOpen = !monitorOptionsOpen;
      monitorOptionsError = '';
      if (monitorOptionsOpen) {
        monitorOptionNewOnly = false;
        monitorOptionTypes = { album: true, single: true, ep: true };
      }
      updatePanel();
      return;
    }
    await startApiMonitor(info);
  }

  function onDownloadAllClick() {
    if (bulkIsBusy()) return;
    if (!config.signedIn) {
      openOptions();
      return;
    }
    clearMonitorAutoTimer();
    monitorOptionsOpen = false;
    monitorOptionsError = '';
    runBulkDownload();
  }

  async function finishBulk(run, info, note, isError, queued) {
    if (bulk !== run) return;
    bulk = null;
    setBridgePaused(false);
    setBulkNote(note, isError);
    if (monitorState.enabled && monitorState.pageKey === info.key) monitorAutoRan = info.key;
    updateAllButtons();
    updatePanel();
    if (queued > 0 && config.signedIn) {
      ensureQueuePoll();
      syncPendingFromQueue();
    }
  }

  async function runBulkDownload() {
    if (bulkIsBusy() || !config.signedIn) return;
    const info = currentPageInfo();
    if (info.kind === 'none') return;
    const run = {
      phase: 'loading',
      cacheGroup: cacheGroupForPage(info),
      loaded: 0,
      total: pageSongCountForButton(info),
      checked: 0,
      checkTotal: 0,
      queueTotal: 0,
      processed: 0,
      queued: 0,
      failed: 0
    };
    bulk = run;
    if (scanTimer) {
      clearTimeout(scanTimer);
      scanTimer = null;
    }
    if (fallbackTimer) {
      clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
    setBridgePaused(true);
    setBulkNote('', false);
    lastError = '';
    matchEpoch++;
    clearLookupQueue();
    updatePanel();
    try {
      const loaded = await loadAllPageSongs(info, run, function (loadedCount, total) {
        if (bulk !== run) return;
        run.loaded = loadedCount;
        if (total) run.total = total;
        else if (loadedCount > run.total) run.total = loadedCount;
        updatePanel();
      });
      if (bulk !== run) return;
      if (!loaded || !loaded.ok) {
        const message = loaded && loaded.error ? loaded.error : 'Could not load all songs on this page.';
        await finishBulk(run, info, 'Download All Missing stopped: ' + message, true, 0);
        return;
      }
      const songs = loaded.songs || [];
      run.total = loaded.total || songs.length;
      run.loaded = songs.length;
      run.rowCount = loaded.rows || songs.length;
      if (!songs.length) {
        await finishBulk(run, info, 'No songs were found on this page.', true, 0);
        return;
      }
      for (const song of songs) {
        if (!songsByKey.has(song.key)) songsByKey.set(song.key, song);
        const state = ensureState(song.key, song);
        state.song = Object.assign(state.song || {}, song);
      }
      syncRows();
      run.phase = 'checking';
      run.checkTotal = songs.length;
      run.checked = 0;
      updatePanel();
      const checked = await bulkCheckSongs(run, songs);
      if (bulk !== run) return;
      if (!checked.ok) {
        if (!checked.canceled) {
          await finishBulk(run, info, 'Download All Missing stopped: ' + (checked.error || 'could not check your library') + '.', true, 0);
        }
        return;
      }
      const missingSongs = checked.missingSongs || [];
      const missingTotal = Number(checked.missingTotal) || missingSongs.length;
      const alreadyQueued = Math.max(0, missingTotal - missingSongs.length);
      const declaredTotal = Number(run.total) || songs.length;
      const group = run.cacheGroup || cacheGroupForPage(info);
      if (group) {
        sendMessage({
          type: 'markGroupChecked',
          group: group,
          checkedCount: songs.length,
          listedCount: declaredTotal,
          missingCount: missingTotal
        });
      }
      const shortLoad = info.kind === 'playlist' && declaredTotal > (Number(run.rowCount) || songs.length);
      const checkedText = 'Checked ' + formatCount(songs.length) + ' playable songs of ' + formatCount(declaredTotal) + ' listed.';
      const normalCheckedText = 'Checked ' + formatCount(songs.length) + ' songs.';
      if (!missingSongs.length) {
        const allQueuedNote = alreadyQueued > 0
          ? (shortLoad ? checkedText : normalCheckedText) + ' ' + formatCount(alreadyQueued) + ' missing song' + (alreadyQueued === 1 ? ' is' : 's are') + ' already in the Downtify queue.'
          : (shortLoad ? checkedText : normalCheckedText) + ' All are already in your Downtify library.';
        await finishBulk(run, info, allQueuedNote, false, 0);
        return;
      }
      run.phase = 'queueing';
      run.queueTotal = missingSongs.length;
      run.processed = 0;
      run.queued = 0;
      run.failed = 0;
      updatePanel();
      const queued = await queueBulkDownloads(run, missingSongs);
      if (bulk !== run) return;
      if (!queued.ok) {
        if (!queued.canceled) {
          await finishBulk(run, info, 'Download All Missing stopped: ' + (queued.error || 'could not queue the downloads') + '.', true, run.queued);
        }
        return;
      }
      const parts = [];
      if (run.queued > 0) parts.push('queued ' + formatCount(run.queued) + ' missing song' + (run.queued === 1 ? '' : 's'));
      if (alreadyQueued > 0) parts.push(formatCount(alreadyQueued) + ' already in the queue');
      if (queued.alreadyOwned > 0) parts.push(formatCount(queued.alreadyOwned) + ' were already in your library');
      if (run.failed > 0) parts.push(formatCount(run.failed) + ' could not be queued');
      let note = shortLoad ? checkedText : normalCheckedText;
      if (parts.length) {
        const text = parts.join(', ');
        note += ' ' + text.charAt(0).toUpperCase() + text.slice(1) + '.';
      }
      await finishBulk(run, info, note, run.failed > 0, run.queued);
    } catch (err) {
      if (bulk === run) {
        await finishBulk(run, info, 'Download All Missing stopped: ' + (err && err.message ? err.message : 'unknown error') + '.', true, 0);
      }
    }
  }

  async function loadAllPageSongs(info, run, onProgress) {
    const se = document.scrollingElement || document.documentElement;
    const startScroll = se ? se.scrollTop : 0;
    let total = info.kind === 'playlist' ? getPlaylistTotal() : 0;
    let songs = [];
    if (info.kind === 'playlist') {
      const deadline = Date.now() + 10 * 60 * 1000;
      const playlistSongs = new Map();
      let parsedRows = 0;
      let lastRows = -1;
      let stuck = 0;
      let metaWait = 0;
      let timedOut = false;
      for (let guard = 0; guard < 240; guard++) {
        if (bulk !== run) return { ok: false, canceled: true, songs: [] };
        if (currentPageInfo().key !== info.key) return { ok: false, canceled: true, songs: [] };
        const shelf = getVisiblePlaylistShelf(info.listId);
        if (!shelf) {
          await sleep(250);
          continue;
        }
        const rows = playlistLoadedRowCount(shelf);
        if (rows < parsedRows) {
          parsedRows = 0;
          playlistSongs.clear();
        }
        if (rows > parsedRows) parsedRows = appendPlaylistSongs(shelf, playlistSongs, parsedRows);
        songs = Array.from(playlistSongs.values());
        const meta = playlistShelfMeta(shelf);
        const headerTotal = getPlaylistTotal();
        if (headerTotal) total = headerTotal;
        if (onProgress) onProgress(Math.max(rows, songs.length), total || 0);
        if (total > 0 && rows >= total) break;
        let hasContinuation = meta.hasContinuation;
        if (!meta.known) {
          if (total > 0 && rows < total) {
            hasContinuation = true;
          } else if (metaWait < 12) {
            metaWait++;
            await sleep(250);
            if (bulk !== run) return { ok: false, canceled: true, songs: [] };
            continue;
          }
        }
        metaWait = 0;
        if (!hasContinuation) {
          if (meta.known) break;
          if (rows === lastRows) break;
          lastRows = rows;
          await sleep(300);
          if (bulk !== run) return { ok: false, canceled: true, songs: [] };
          continue;
        }
        lastRows = rows;
        if (Date.now() > deadline) {
          timedOut = true;
          break;
        }
        if (se) se.scrollTop = se.scrollHeight;
        let grew = false;
        // Sections can take several seconds to load on a slow connection.
        for (let wait = 0; wait < 40; wait++) {
          await sleep(300);
          if (bulk !== run) return { ok: false, canceled: true, songs: [] };
          const nextShelf = getVisiblePlaylistShelf(info.listId);
          if (!nextShelf) continue;
          const nextRows = playlistLoadedRowCount(nextShelf);
          const nextMeta = playlistShelfMeta(nextShelf);
          const continuationEnded = meta.known && nextMeta.known && !nextMeta.hasContinuation;
          const tokenChanged = meta.known && nextMeta.known && nextMeta.token !== meta.token;
          if (nextRows > rows || continuationEnded || tokenChanged) {
            grew = true;
            break;
          }
        }
        if (grew) {
          stuck = 0;
          continue;
        }
        stuck++;
        if (stuck >= 2) break;
        if (se) {
          se.scrollTop = Math.max(0, se.scrollHeight - se.clientHeight - 250);
          await sleep(200);
          if (bulk !== run) return { ok: false, canceled: true, songs: [] };
          se.scrollTop = se.scrollHeight;
        }
      }
      if (timedOut && total > 0) {
        const partial = collectPlaylistSongs(getVisiblePlaylistShelf(info.listId));
        if (partial.length < total) {
          if (bulk === run && se && currentPageInfo().key === info.key) {
            try { se.scrollTop = startScroll; } catch (err) {}
          }
          return { ok: false, error: 'This page took too long to load all songs. Try again.' };
        }
      }
    } else if (info.kind === 'artist') {
      let previousCount = -1;
      for (let pass = 0; pass < 3; pass++) {
        if (bulk !== run) return { ok: false, canceled: true, songs: [] };
        if (currentPageInfo().key !== info.key) return { ok: false, canceled: true, songs: [] };
        if (se) se.scrollTop = 0;
        await sleep(180);
        let bottomStable = 0;
        for (let guard = 0; guard < 80; guard++) {
          if (bulk !== run) return { ok: false, canceled: true, songs: [] };
          if (currentPageInfo().key !== info.key) return { ok: false, canceled: true, songs: [] };
          const viewport = window.innerHeight || 900;
          const step = Math.max(280, Math.round(viewport * 0.72));
          const maxScroll = se ? Math.max(0, se.scrollHeight - (se.clientHeight || viewport)) : 0;
          const nextTop = Math.min(maxScroll, (se ? se.scrollTop : 0) + step);
          if (se) se.scrollTop = nextTop;
          await sleep(170);
          const current = collectArtistSongs();
          if (current.length) songs = current;
          if (onProgress) onProgress(current.length, 0);
          if (se && nextTop >= maxScroll - 2) {
            await sleep(420);
            const bottomSongs = collectArtistSongs();
            if (bottomSongs.length) songs = bottomSongs;
            if (onProgress) onProgress(bottomSongs.length, 0);
            const newMax = Math.max(0, se.scrollHeight - (se.clientHeight || viewport));
            if (newMax > nextTop + 20) continue;
            if (bottomSongs.length === current.length) {
              bottomStable++;
              if (bottomStable >= 2) break;
            } else {
              bottomStable = 0;
            }
          }
        }
        const passSongs = collectArtistSongs();
        if (passSongs.length) songs = passSongs;
        if (pass > 0 && passSongs.length === previousCount) break;
        previousCount = passSongs.length;
      }
    }
    if (!songs.length) songs = collectPageSongs(info);
    songs = dedupeSongs(songs);
    let loadedRows = songs.length;
    if (info.kind === 'playlist') {
      loadedRows = playlistLoadedRowCount(getVisiblePlaylistShelf(info.listId)) || songs.length;
      const t = getPlaylistTotal();
      if (t) total = t;
      else if (!total) total = songs.length;
    } else {
      total = songs.length;
    }
    if (bulk === run && se && currentPageInfo().key === info.key) {
      try { se.scrollTop = startScroll; } catch (err) {}
    }
    return { ok: true, songs: songs, total: total || songs.length, rows: loadedRows };
  }

  async function bulkCheckSongs(run, songs) {
    const chunks = [];
    for (let i = 0; i < songs.length; i += 200) chunks.push(songs.slice(i, i + 200));
    const missing = [];
    let missingTotal = 0;
    let next = 0;
    let checked = 0;
    let failed = false;
    let failureMessage = '';
    async function worker() {
      while (!failed && bulk === run) {
        const index = next++;
        if (index >= chunks.length) return;
        const chunk = chunks[index];
        const response = await sendMessage({ type: 'matchSongs', songs: chunk, group: run.cacheGroup || cacheGroupForPage() });
        if (bulk !== run) return;
        if (!response || !response.ok) {
          const code = response && response.code ? response.code : '';
          if (code === 'unauthorized' || code === 'not_signed_in') {
            failureMessage = response && response.error ? response.error : 'Sign in to Downtify again.';
            handleSignedOut(failureMessage);
          } else {
            failureMessage = response && response.error ? response.error : 'Could not check your Downtify library.';
          }
          failed = true;
          return;
        }
        const results = response.results && typeof response.results === 'object' ? response.results : {};
        const now = Date.now();
        for (const raw of chunk) {
          const song = normalizeSong(raw) || raw;
          const state = ensureState(song.key, song);
          state.song = Object.assign(state.song || {}, song);
          const result = results[song.key];
          if (result && result.state === 'owned') {
            state.status = 'owned';
            state.rechecking = false;
            state.cached = false;
            state.file = result.file || '';
            state.match = result.match || '';
            state.libraryTitle = result.libraryTitle || '';
            state.libraryArtist = result.libraryArtist || '';
            state.error = '';
            state.jobId = '';
            state.progress = 0;
            state.missingPolls = 0;
            state.reconciling = false;
            const checkedAt = Number(result.checkedAt) || now;
            rememberCacheEntry(song.key, {
              state: 'owned',
              file: state.file,
              match: state.match,
              libraryTitle: state.libraryTitle,
              libraryArtist: state.libraryArtist,
              checkedAt: checkedAt,
              updatedAt: checkedAt,
              job: null
            });
          } else {
            missingTotal++;
            const previous = cacheByKey.get(song.key) || null;
            const activeJob = state.status === 'working' || state.status === 'queued' || state.status === 'downloading';
            if (!activeJob) {
              state.status = 'missing';
              state.file = '';
              state.match = '';
              state.libraryTitle = '';
              state.libraryArtist = '';
              state.error = '';
              state.jobId = '';
              state.progress = 0;
              state.missingPolls = 0;
              state.reconciling = false;
            }
            state.rechecking = false;
            state.cached = false;
            const checkedAt = Number(result && result.checkedAt) || now;
            let keepJob = previous && previous.state === 'missing' && isPendingJob(previous.job) ? previous.job : null;
            if (activeJob && !keepJob) {
              keepJob = {
                status: state.status,
                jobId: state.jobId || '',
                progress: Number(state.progress) || 0,
                since: now
              };
            }
            rememberCacheEntry(song.key, {
              state: 'missing',
              file: '',
              match: '',
              libraryTitle: '',
              libraryArtist: '',
              checkedAt: checkedAt,
              updatedAt: checkedAt,
              job: keepJob
            });
            if (!activeJob) missing.push(song);
          }
        }
        checked += chunk.length;
        run.checked = Math.min(songs.length, checked);
        updateKeysButtons(chunk);
        updatePanel();
      }
    }
    const workers = Math.min(2, chunks.length);
    await Promise.all(Array.from({ length: workers }, function () { return worker(); }));
    if (bulk !== run) return { ok: false, canceled: true, missingSongs: [] };
    if (failed) return { ok: false, error: failureMessage, missingSongs: [] };
    const missingKeys = new Set(missing.map(function (song) { return song.key; }));
    const ordered = songs.map(function (song) { return normalizeSong(song) || song; })
      .filter(function (song) { return missingKeys.has(song.key); });
    return { ok: true, missingSongs: ordered, missingTotal: missingTotal };
  }

  async function queueBulkDownloads(run, missingSongs) {
    let alreadyOwned = 0;
    for (let start = 0; start < missingSongs.length; start += 20) {
      if (bulk !== run) return { ok: false, canceled: true, alreadyOwned: alreadyOwned };
      const chunk = missingSongs.slice(start, start + 20);
      for (const song of chunk) {
        const state = ensureState(song.key, song);
        state.status = 'working';
        state.rechecking = false;
        state.cached = false;
        state.error = '';
      }
      updateKeysButtons(chunk);
      updatePanel();
      const response = await sendMessage({ type: 'downloadSongs', songs: chunk });
      if (bulk !== run) {
        // The page or account changed while this chunk was in flight. Clear
        // the temporary working state so these songs can be retried later.
        for (const song of chunk) {
          const state = states.get(song.key);
          if (state && state.status === 'working' && !state.jobId) {
            state.status = 'missing';
            state.rechecking = false;
            state.error = '';
            state.cached = false;
          }
        }
        updateKeysButtons(chunk);
        updatePanel();
        return { ok: false, canceled: true, alreadyOwned: alreadyOwned };
      }
      if (!response || !response.ok) {
        const code = response && response.code ? response.code : '';
        const message = response && response.error ? response.error : 'Could not queue the downloads.';
        if (code === 'unauthorized' || code === 'not_signed_in') handleSignedOut(message);
        for (const song of chunk) {
          const state = states.get(song.key);
          if (state) {
            state.status = 'error';
            state.error = message;
            state.rechecking = false;
          }
        }
        run.failed += chunk.length;
        run.processed += chunk.length;
        updateKeysButtons(chunk);
        updatePanel();
        return { ok: false, error: message, alreadyOwned: alreadyOwned };
      }
      const results = Array.isArray(response.results) ? response.results : [];
      const byKey = new Map();
      for (const row of results) {
        if (row && row.key) byKey.set(row.key, row);
      }
      const now = Date.now();
      for (const song of chunk) {
        const state = ensureState(song.key, song);
        const res = byKey.get(song.key);
        if (res && res.ok && res.state === 'owned') {
          state.status = 'owned';
          state.rechecking = false;
          state.cached = false;
          state.file = res.file || '';
          state.match = 'already_in_library';
          state.error = '';
          state.jobId = '';
          state.progress = 0;
          state.missingPolls = 0;
          state.reconciling = false;
          rememberCacheEntry(song.key, {
            state: 'owned',
            file: state.file,
            match: 'already_in_library',
            libraryTitle: '',
            libraryArtist: '',
            checkedAt: now,
            updatedAt: now,
            job: null
          });
          alreadyOwned++;
        } else if (res && res.ok && res.state === 'queued') {
          const previous = cacheByKey.get(song.key) || null;
          state.status = 'queued';
          state.rechecking = false;
          state.cached = false;
          state.jobId = res.jobId || '';
          state.progress = 0;
          state.error = '';
          state.missingPolls = 0;
          state.reconciling = false;
          rememberCacheEntry(song.key, {
            state: 'missing',
            file: '',
            match: '',
            libraryTitle: '',
            libraryArtist: '',
            checkedAt: (previous && previous.checkedAt) || now,
            updatedAt: now,
            job: { status: 'queued', jobId: res.jobId || '', progress: 0, since: now }
          });
          run.queued++;
        } else {
          const message = res && res.error ? res.error : 'Could not start the download.';
          state.status = 'error';
          state.rechecking = false;
          state.jobId = '';
          state.error = message;
          const previous = cacheByKey.get(song.key) || null;
          if (previous && previous.job) rememberCacheEntry(song.key, Object.assign({}, previous, { job: null, updatedAt: now }));
          run.failed++;
        }
      }
      run.processed += chunk.length;
      updateKeysButtons(chunk);
      updatePanel();
      ensureQueuePoll();
    }
    return { ok: true, alreadyOwned: alreadyOwned };
  }

  // Multi-select bar: adds a button that queues only the selected songs that
  // are missing. Songs already in the Downtify library or queue are skipped.
  function selectButtonLabel() {
    if (selectRun) {
      if (selectRun.phase === 'checking') {
        return selectRun.total === 1 ? 'Checking selected song…' : 'Checking selected songs…';
      }
      return selectRun.total === 1 ? 'Downloading selected song…' : 'Downloading selected songs…';
    }
    if (selectNotice && Date.now() < selectNotice.until) return selectNotice.text;
    return 'Download selected songs';
  }

  function updateSelectButton(btn) {
    let target = btn || null;
    if (!target && selectBtnEl && selectBtnEl.isConnected) target = selectBtnEl;
    if (!target && selectBarEl && selectBarEl.isConnected) {
      try { target = selectBarEl.querySelector('.dtym-select-btn[data-dtym-select-btn="1"]'); } catch (err) { target = null; }
    }
    if (!target) return;
    const busy = !!selectRun;
    const noticeActive = !busy && !!(selectNotice && Date.now() < selectNotice.until);
    const label = selectButtonLabel();
    const labelEl = target.querySelector('.dtym-select-btn-label');
    if (labelEl && labelEl.textContent !== label) labelEl.textContent = label;
    let description = 'Download the selected songs that are missing in Downtify. Songs already in your library are skipped.';
    if (busy) description = 'Selected songs are being checked and added to Downtify.';
    else if (noticeActive) {
      description = 'Download selected songs: ' + selectNotice.text + '.';
    }
    if (target.title !== description) target.title = description;
    if (target.getAttribute('aria-label') !== label) target.setAttribute('aria-label', label);
    if (target.disabled !== busy) target.disabled = busy;
    const state = busy ? 'busy' : (noticeActive && selectNotice.isError ? 'error' : 'idle');
    if (target.dataset.state !== state) target.dataset.state = state;
  }

  function setSelectNotice(text, isError, durationMs) {
    if (selectNoticeTimer) {
      clearTimeout(selectNoticeTimer);
      selectNoticeTimer = null;
    }
    if (!text) {
      selectNotice = null;
      updateSelectButton();
      return;
    }
    const ms = Math.max(1000, Number(durationMs) || 5000);
    selectNotice = { text: text, isError: !!isError, until: Date.now() + ms };
    selectNoticeTimer = setTimeout(function () {
      selectNoticeTimer = null;
      if (selectRun) return;
      selectNotice = null;
      updateSelectButton();
    }, ms + 50);
    updateSelectButton();
  }

  function buildSelectButton() {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'dtym-select-btn';
    btn.dataset.dtymSelectBtn = '1';
    btn.dataset.state = 'idle';
    const iconHolder = makeEl('span', 'dtym-select-btn-icon');
    iconHolder.appendChild(makeIcon('download'));
    const label = makeEl('span', 'dtym-select-btn-label', 'Download selected songs');
    btn.append(iconHolder, label);
    btn.addEventListener('click', function (event) {
      event.preventDefault();
      event.stopPropagation();
      if (event.stopImmediatePropagation) event.stopImmediatePropagation();
      onSelectDownloadClick();
    });
    const stop = function (event) { event.stopPropagation(); };
    for (const name of ['pointerdown', 'mousedown', 'mouseup', 'pointerup', 'touchstart', 'touchend']) {
      btn.addEventListener(name, stop, { passive: true });
    }
    return btn;
  }

  function syncSelectBar() {
    let bar = null;
    try { bar = document.querySelector('ytmusic-multi-select-menu-bar'); } catch (err) { bar = null; }
    if (!bar) {
      if (selectDialogEl) {
        try { selectDialogEl.classList.remove('dtym-select-dialog'); } catch (err) {}
        selectDialogEl = null;
      }
      selectBarEl = null;
      selectBtnEl = null;
      return;
    }
    let dialog = null;
    try { dialog = bar.closest ? bar.closest('ytmusic-dialog, tp-yt-paper-dialog') : null; } catch (err) { dialog = null; }
    if (dialog !== selectDialogEl) {
      if (selectDialogEl) {
        try { selectDialogEl.classList.remove('dtym-select-dialog'); } catch (err) {}
      }
      selectDialogEl = dialog;
    }
    if (dialog && !dialog.classList.contains('dtym-select-dialog')) dialog.classList.add('dtym-select-dialog');
    if (!bar.classList.contains('dtym-select-bar')) bar.classList.add('dtym-select-bar');
    let btn = null;
    try { btn = bar.querySelector('.dtym-select-btn[data-dtym-select-btn="1"]'); } catch (err) { btn = null; }
    if (!btn) btn = buildSelectButton();
    // Put the button just before the three-dot "More actions" menu.
    let menu = null;
    try { menu = bar.querySelector('#multiSelectMenu ytmusic-menu-renderer'); } catch (err) { menu = null; }
    let moreShape = null;
    if (menu) {
      try {
        const shapes = Array.from(menu.children).filter(function (el) {
          return el.tagName === 'YT-BUTTON-SHAPE' && el.querySelector('button');
        });
        moreShape = shapes.find(function (el) {
          const shapeBtn = el.querySelector('button');
          return !!shapeBtn && shapeBtn.getAttribute('aria-label') === 'More actions';
        }) || shapes[shapes.length - 1] || null;
      } catch (err) { moreShape = null; }
    }
    if (menu && moreShape) {
      if (btn.parentNode !== menu || btn.nextElementSibling !== moreShape) menu.insertBefore(btn, moreShape);
    } else if (btn.parentNode !== bar || btn !== bar.lastElementChild) {
      bar.appendChild(btn);
    }
    selectBarEl = bar;
    selectBtnEl = btn;
    updateSelectButton(btn);
  }

  function collectSelectedSongs() {
    const byKey = new Map();
    let rows = [];
    try {
      const selector = parser.ROW_SELECTOR.split(',').map(function (part) {
        return part.trim() + '[is-checked]';
      }).join(', ');
      rows = document.querySelectorAll(selector);
    } catch (err) {
      rows = [];
    }
    for (const row of rows) {
      const key = row.getAttribute('data-dtym-key') || '';
      let song = key && songsByKey.has(key) ? normalizeSong(songsByKey.get(key)) : null;
      if (!song) {
        try { song = normalizeSong(parser.parseRow(row)); } catch (err) { song = null; }
      }
      if (!song) continue;
      if (!byKey.has(song.key)) byKey.set(song.key, song);
    }
    return Array.from(byKey.values());
  }

  async function onSelectDownloadClick() {
    if (selectRun) return;
    if (!config.signedIn) {
      openOptions();
      return;
    }
    const songs = collectSelectedSongs();
    if (!songs.length) {
      setSelectNotice('No playable songs selected', true, 3500);
      return;
    }
    await runSelectedDownloads(songs);
  }

  async function runSelectedDownloads(songs) {
    if (selectRun) return;
    const run = { phase: 'checking', total: songs.length, checked: 0 };
    selectRun = run;
    if (selectNoticeTimer) {
      clearTimeout(selectNoticeTimer);
      selectNoticeTimer = null;
    }
    selectNotice = null;
    updateSelectButton();
    setBulkNote('Checking the selected songs…', false);
    updatePanel();
    try {
      const skippedAlready = [];
      const skippedQueue = [];
      const candidates = [];
      for (const song of songs) {
        if (!songsByKey.has(song.key)) songsByKey.set(song.key, song);
        const state = ensureState(song.key, song);
        state.song = Object.assign(state.song || {}, song);
        if (state.status === 'owned') {
          skippedAlready.push(song);
          continue;
        }
        if (state.status === 'working' || state.status === 'queued' || state.status === 'downloading') {
          skippedQueue.push(song);
          continue;
        }
        candidates.push(song);
      }
      syncRows();

      let checkedOwned = 0;
      let failed = false;
      let failedAuth = false;
      let failureMessage = '';
      if (candidates.length) {
        const chunks = [];
        for (let i = 0; i < candidates.length; i += 200) chunks.push(candidates.slice(i, i + 200));
        let next = 0;
        let checked = 0;
        async function worker() {
          while (!failed) {
            const index = next++;
            if (index >= chunks.length) return;
            const chunk = chunks[index];
            const response = await sendMessage({ type: 'matchSongs', songs: chunk, group: cacheGroupForPage() });
            if (failed) return;
            if (!response || !response.ok) {
              failed = true;
              failedAuth = !!(response && (response.code === 'unauthorized' || response.code === 'not_signed_in'));
              failureMessage = response && response.error ? response.error : 'Could not check your Downtify library.';
              return;
            }
            const results = response.results && typeof response.results === 'object' ? response.results : {};
            const now = Date.now();
            for (const song of chunk) {
              const state = ensureState(song.key, song);
              state.song = Object.assign(state.song || {}, song);
              const result = results[song.key];
              if (result && result.state === 'owned') {
                checkedOwned++;
                state.status = 'owned';
                state.rechecking = false;
                state.cached = false;
                state.file = result.file || '';
                state.match = result.match || '';
                state.libraryTitle = result.libraryTitle || '';
                state.libraryArtist = result.libraryArtist || '';
                state.error = '';
                state.jobId = '';
                state.progress = 0;
                state.missingPolls = 0;
                state.reconciling = false;
                const checkedAt = Number(result.checkedAt) || now;
                rememberCacheEntry(song.key, {
                  state: 'owned',
                  file: state.file,
                  match: state.match,
                  libraryTitle: state.libraryTitle,
                  libraryArtist: state.libraryArtist,
                  checkedAt: checkedAt,
                  updatedAt: checkedAt,
                  job: null
                });
              } else {
                const previous = cacheByKey.get(song.key) || null;
                state.status = 'missing';
                state.rechecking = false;
                state.cached = false;
                state.file = '';
                state.match = '';
                state.libraryTitle = '';
                state.libraryArtist = '';
                state.error = '';
                state.jobId = '';
                state.progress = 0;
                state.missingPolls = 0;
                state.reconciling = false;
                const checkedAt = Number(result && result.checkedAt) || now;
                const keepJob = previous && previous.state === 'missing' && isPendingJob(previous.job) ? previous.job : null;
                rememberCacheEntry(song.key, {
                  state: 'missing',
                  file: '',
                  match: '',
                  libraryTitle: '',
                  libraryArtist: '',
                  checkedAt: checkedAt,
                  updatedAt: checkedAt,
                  job: keepJob
                });
              }
            }
            checked += chunk.length;
            run.checked = Math.min(candidates.length, checked);
            updateKeysButtons(chunk);
            updatePanel();
          }
        }
        await Promise.all(Array.from({ length: Math.min(2, chunks.length) }, function () { return worker(); }));
      }

      if (failed) {
        selectRun = null;
        if (failedAuth) {
          handleSignedOut(failureMessage || 'Sign in to Downtify again.');
          setSelectNotice('Sign in needed', true, 6000);
        } else {
          setBulkNote('Download selected songs stopped: ' + (failureMessage || 'could not check your library') + '.', true);
          setSelectNotice('Could not check songs', true, 6000);
        }
        updatePanel();
        return;
      }
      lastError = '';

      const missingSongs = candidates.filter(function (song) {
        const state = states.get(song.key);
        return !!state && state.status === 'missing';
      });
      const alreadyDownloaded = skippedAlready.length + checkedOwned;
      if (!missingSongs.length) {
        const parts = [];
        if (alreadyDownloaded) {
          parts.push(formatCount(alreadyDownloaded) + (alreadyDownloaded === 1
            ? ' is already in your Downtify library'
            : ' are already in your Downtify library'));
        }
        if (skippedQueue.length) {
          parts.push(formatCount(skippedQueue.length) + (skippedQueue.length === 1
            ? ' is already in the Downtify queue'
            : ' are already in the Downtify queue'));
        }
        setBulkNote('Selected songs: ' + (parts.length ? parts.join('; ') + '. Nothing new was queued.' : 'nothing to download.'), false);
        selectRun = null;
        setSelectNotice(alreadyDownloaded && !skippedQueue.length ? 'Already downloaded' : 'Nothing to download', false, 5000);
        updatePanel();
        return;
      }

      run.phase = 'queueing';
      updateSelectButton();
      setBulkNote('Adding the missing selected songs to the Downtify queue.', false);
      updatePanel();
      let queuedCount = 0;
      let alreadyOwnedCount = 0;
      let failedCount = 0;
      let queueError = '';
      let queueAuth = false;
      for (let start = 0; start < missingSongs.length; start += 20) {
        const chunk = missingSongs.slice(start, start + 20);
        for (const song of chunk) {
          const state = ensureState(song.key, song);
          state.status = 'working';
          state.rechecking = false;
          state.cached = false;
          state.error = '';
        }
        updateKeysButtons(chunk);
        updatePanel();
        const response = await sendMessage({ type: 'downloadSongs', songs: chunk });
        if (!response || !response.ok) {
          const code = response && response.code ? response.code : '';
          const message = response && response.error ? response.error : 'Could not queue the downloads.';
          queueError = message;
          if (code === 'unauthorized' || code === 'not_signed_in') {
            queueAuth = true;
            handleSignedOut(message);
            break;
          }
          for (const song of chunk) {
            const state = states.get(song.key);
            if (state) {
              state.status = 'error';
              state.error = message;
              state.rechecking = false;
            }
          }
          failedCount += chunk.length;
          updateKeysButtons(chunk);
          updatePanel();
          break;
        }
        const results = Array.isArray(response.results) ? response.results : [];
        const byKey = new Map();
        for (const row of results) {
          if (row && row.key) byKey.set(row.key, row);
        }
        const now = Date.now();
        for (const song of chunk) {
          const state = ensureState(song.key, song);
          const res = byKey.get(song.key);
          if (res && res.ok && res.state === 'owned') {
            state.status = 'owned';
            state.rechecking = false;
            state.cached = false;
            state.file = res.file || '';
            state.match = 'already_in_library';
            state.error = '';
            state.jobId = '';
            state.progress = 0;
            state.missingPolls = 0;
            state.reconciling = false;
            rememberCacheEntry(song.key, {
              state: 'owned',
              file: state.file,
              match: 'already_in_library',
              libraryTitle: '',
              libraryArtist: '',
              checkedAt: now,
              updatedAt: now,
              job: null
            });
            alreadyOwnedCount++;
          } else if (res && res.ok && res.state === 'queued') {
            const previous = cacheByKey.get(song.key) || null;
            state.status = 'queued';
            state.rechecking = false;
            state.cached = false;
            state.jobId = res.jobId || '';
            state.progress = 0;
            state.error = '';
            state.missingPolls = 0;
            state.reconciling = false;
            rememberCacheEntry(song.key, {
              state: 'missing',
              file: '',
              match: '',
              libraryTitle: '',
              libraryArtist: '',
              checkedAt: (previous && previous.checkedAt) || now,
              updatedAt: now,
              job: { status: 'queued', jobId: res.jobId || '', progress: 0, since: now }
            });
            queuedCount++;
          } else {
            const message = res && res.error ? res.error : 'Could not start the download.';
            state.status = 'error';
            state.rechecking = false;
            state.jobId = '';
            state.error = message;
            const previous = cacheByKey.get(song.key) || null;
            if (previous && previous.job) rememberCacheEntry(song.key, Object.assign({}, previous, { job: null, updatedAt: now }));
            failedCount++;
          }
        }
        run.checked = Math.min(songs.length, start + chunk.length);
        updateKeysButtons(chunk);
        updatePanel();
      }

      if (queuedCount > 0 && config.signedIn) {
        ensureQueuePoll();
        syncPendingFromQueue();
      }
      const totalSkipped = alreadyDownloaded + skippedQueue.length + alreadyOwnedCount;
      const parts = [];
      if (queuedCount > 0) parts.push('queued ' + formatCount(queuedCount) + ' missing song' + (queuedCount === 1 ? '' : 's'));
      if (totalSkipped > 0) parts.push(formatCount(totalSkipped) + ' already downloaded or in the queue');
      if (failedCount > 0) parts.push(formatCount(failedCount) + ' could not be queued');
      let note = 'Selected songs: ' + parts.join(', ') + '.';
      if (queueError) {
        note = queueAuth
          ? queueError
          : 'Download selected songs stopped: ' + queueError + (queuedCount > 0 ? ' (' + formatCount(queuedCount) + ' queued first).' : '.');
      }
      const isError = failedCount > 0 || !!queueError;
      setBulkNote(note, isError);
      selectRun = null;
      let notice = 'Nothing to download';
      if (queueAuth) notice = 'Sign in needed';
      else if (queuedCount > 0 && failedCount > 0) notice = 'Queued ' + queuedCount + ' · failed ' + failedCount;
      else if (queuedCount > 0) notice = 'Queued ' + queuedCount + ' song' + (queuedCount === 1 ? '' : 's');
      else if (failedCount > 0) notice = 'Download failed';
      else if (alreadyOwnedCount > 0 || alreadyDownloaded > 0) notice = 'Already downloaded';
      setSelectNotice(notice, isError, isError ? 7000 : 5000);
      updatePanel();
    } catch (err) {
      setBulkNote('Download selected songs stopped: ' + (err && err.message ? err.message : 'unknown error') + '.', true);
      selectRun = null;
      setSelectNotice('Download failed', true, 7000);
      updatePanel();
    }
  }

  // ---------------------------------------------------------------------------
  // Liked Music sort control and catalog
  // ---------------------------------------------------------------------------

  function cleanSortText(value) {
    return String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  }

  function sortDropdownParts(dropdown) {
    const trigger = dropdown.querySelector('#trigger tp-yt-paper-button, #trigger [role="button"], tp-yt-paper-button#label, #trigger');
    const labelEl = dropdown.querySelector('#icon-label');
    return {
      trigger: trigger,
      label: cleanSortText(labelEl ? labelEl.textContent : ''),
      aria: cleanSortText(trigger ? trigger.getAttribute('aria-label') : '')
    };
  }

  function findSortDropdown() {
    let nodes = [];
    try { nodes = document.querySelectorAll('yt-dropdown-menu'); } catch (err) { return null; }
    const shelf = getVisiblePlaylistShelf('LM') || getVisiblePlaylistShelf('');
    let fallback = null;
    for (const dropdown of nodes) {
      if (!isElementVisible(dropdown)) continue;
      const parts = sortDropdownParts(dropdown);
      const matches = /^sort$/i.test(parts.label) || /^ordering$/i.test(parts.aria) || /^sort\b/i.test(parts.aria);
      if (!matches) continue;
      if (dropdown.closest && dropdown.closest(
        'ytmusic-playlist-header-renderer, ytmusic-editable-playlist-detail-header-renderer, ' +
        'ytmusic-detail-header-renderer, ytmusic-responsive-header-renderer')) return dropdown;
      if (!fallback && shelf) {
        try {
          const rect = dropdown.getBoundingClientRect();
          const shelfRect = shelf.getBoundingClientRect();
          if (rect.bottom <= shelfRect.top + 8) return dropdown;
        } catch (err) {}
      }
      if (!fallback) fallback = dropdown;
    }
    return fallback;
  }

  function sortListbox(dropdown) {
    if (!dropdown) return null;
    return dropdown.querySelector('tp-yt-paper-listbox#menu') ||
      dropdown.querySelector('tp-yt-iron-dropdown tp-yt-paper-listbox');
  }

  function sortItemLabel(el) {
    if (!el) return '';
    const item = el.querySelector ? (el.querySelector('.item') || el.querySelector('tp-yt-paper-item')) : null;
    return cleanSortText(item ? item.textContent : el.textContent);
  }

  function getSortItems(dropdown) {
    const box = sortListbox(dropdown);
    if (!box) return [];
    const out = [];
    let anchors = [];
    try { anchors = box.querySelectorAll('a.yt-simple-endpoint, a[role="option"], a'); } catch (err) { anchors = []; }
    for (const anchor of anchors) {
      const label = sortItemLabel(anchor);
      if (!label) continue;
      const paperItem = anchor.querySelector('tp-yt-paper-item');
      const selected = anchor.classList.contains('iron-selected') ||
        anchor.getAttribute('aria-selected') === 'true' ||
        !!(paperItem && (paperItem.hasAttribute('selected') || paperItem.classList.contains('iron-selected') ||
          paperItem.getAttribute('aria-selected') === 'true'));
      out.push({ label: label, anchor: anchor, target: paperItem || anchor, selected: selected });
    }
    if (out.length) return out;
    let paperItems = [];
    try { paperItems = box.querySelectorAll('tp-yt-paper-item'); } catch (err) { paperItems = []; }
    for (const item of paperItems) {
      const label = sortItemLabel(item);
      if (!label) continue;
      const selected = item.hasAttribute('selected') || item.classList.contains('iron-selected') ||
        item.getAttribute('aria-selected') === 'true';
      out.push({ label: label, anchor: item, target: item, selected: selected });
    }
    return out;
  }

  function sortItemsVisible(dropdown) {
    const items = getSortItems(dropdown);
    if (!items.length) return false;
    for (const item of items) {
      if (isElementVisible(item.anchor)) return true;
    }
    return false;
  }

  function readSortStateNow(dropdown) {
    const found = dropdown || findSortDropdown();
    if (!found) return { found: false, label: '', options: [] };
    const items = getSortItems(found);
    const selected = items.find(function (item) { return item.selected; });
    const options = [];
    for (const item of items) {
      if (options.indexOf(item.label) === -1) options.push(item.label);
    }
    return { found: true, label: selected ? selected.label : '', options: options };
  }

  async function openSortMenu(dropdown) {
    if (sortItemsVisible(dropdown)) return true;
    const trigger = sortDropdownParts(dropdown).trigger;
    if (!trigger) return false;
    try { trigger.click(); } catch (err) { return false; }
    let deadline = Date.now() + 1500;
    while (Date.now() < deadline) {
      await sleep(80);
      if (sortItemsVisible(dropdown)) return true;
    }
    if (trigger.getAttribute('aria-expanded') !== 'true') {
      try { trigger.click(); } catch (err) {}
      deadline = Date.now() + 1200;
      while (Date.now() < deadline) {
        await sleep(80);
        if (sortItemsVisible(dropdown)) return true;
      }
    }
    return sortItemsVisible(dropdown);
  }

  async function closeSortMenu(dropdown) {
    if (!sortItemsVisible(dropdown)) return;
    try {
      document.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true
      }));
    } catch (err) {}
    await sleep(120);
    if (sortItemsVisible(dropdown)) {
      const trigger = sortDropdownParts(dropdown).trigger;
      if (trigger) {
        try { trigger.click(); } catch (err) {}
        await sleep(120);
      }
    }
  }

  async function waitForSortDropdown(timeoutMs) {
    const deadline = Date.now() + (Number(timeoutMs) || 10000);
    while (Date.now() < deadline) {
      const dropdown = findSortDropdown();
      if (dropdown) return dropdown;
      await sleep(200);
    }
    return null;
  }

  async function getSortState(options) {
    const dropdown = findSortDropdown();
    if (!dropdown) return { ok: false, found: false, label: '', options: [], error: 'Sort menu not found on this page.' };
    const wasOpen = sortItemsVisible(dropdown);
    let items = getSortItems(dropdown);
    if (!items.length || !readSortStateNow(dropdown).label) {
      await openSortMenu(dropdown);
      items = getSortItems(dropdown);
    }
    const state = readSortStateNow(dropdown);
    if (!wasOpen && !(options && options.keepOpen)) await closeSortMenu(dropdown);
    const ok = !!(state.found && state.label && items.length);
    return {
      ok: ok,
      found: state.found,
      label: state.label,
      options: state.options,
      error: ok ? '' : 'Could not read the current Sort setting.'
    };
  }

  async function setSortOptionByLabel(label) {
    const wanted = cleanSortText(label);
    if (!wanted) return { ok: false, changed: false, error: 'Choose a sort option.' };
    const dropdown = findSortDropdown();
    if (!dropdown) return { ok: false, changed: false, error: 'Sort menu not found on this page.' };
    let items = getSortItems(dropdown);
    if (!items.length || !readSortStateNow(dropdown).label) {
      await openSortMenu(dropdown);
      items = getSortItems(dropdown);
    }
    if (!items.length) return { ok: false, changed: false, error: 'Sort options were not found.' };
    const current = readSortStateNow(dropdown);
    const match = items.find(function (item) {
      return item.label.toLowerCase() === wanted.toLowerCase();
    });
    if (!match) {
      await closeSortMenu(dropdown);
      return {
        ok: false, changed: false, from: current.label, to: wanted,
        error: 'Sort option "' + wanted + '" was not found.'
      };
    }
    if (match.selected || (current.label && current.label.toLowerCase() === match.label.toLowerCase())) {
      await closeSortMenu(dropdown);
      return { ok: true, changed: false, from: current.label, to: match.label };
    }
    try {
      match.target.click();
    } catch (err) {
      return {
        ok: false, changed: false, from: current.label, to: match.label,
        error: err && err.message ? err.message : 'Could not choose the sort option.'
      };
    }
    const deadline = Date.now() + 5000;
    let next = current;
    let reached = false;
    while (Date.now() < deadline) {
      await sleep(100);
      const fresh = findSortDropdown() || dropdown;
      next = readSortStateNow(fresh);
      if (next.label && next.label.toLowerCase() === match.label.toLowerCase()) {
        reached = true;
        break;
      }
    }
    const remaining = findSortDropdown() || dropdown;
    await closeSortMenu(remaining);
    if (!reached) {
      return {
        ok: false, changed: false, from: current.label, to: match.label,
        error: 'YouTube Music did not change the sort to "' + match.label + '".'
      };
    }
    return { ok: true, changed: true, from: current.label, to: next.label };
  }

  function isLikedPage() {
    try {
      const url = new URL(location.href);
      return url.hostname === 'music.youtube.com' && url.pathname === '/playlist' &&
        url.searchParams.get('list') === 'LM';
    } catch (err) {
      return false;
    }
  }

  async function waitForLikedShelf(jobState, save, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    let lastBeat = Date.now();
    while (Date.now() < deadline) {
      if (likedCatalogRun !== jobState.id) throw new Error('Catalog stopped.');
      if (!isLikedPage()) throw new Error('The Liked Music page closed.');
      const shelf = getVisiblePlaylistShelf('LM');
      if (shelf && playlistLoadedRowCount(shelf) > 0) return shelf;
      if (Date.now() - lastBeat > 2000) {
        lastBeat = Date.now();
        await save({});
      }
      await sleep(250);
    }
    return null;
  }

  async function loadAllLikedSongs(jobState, save) {
    const se = document.scrollingElement || document.documentElement;
    if (se) {
      try { se.scrollTop = 0; } catch (err) {}
    }
    const firstShelf = await waitForLikedShelf(jobState, save, 20000);
    if (!firstShelf) throw new Error('Liked Music songs did not load.');
    let total = getPlaylistTotal();
    const playlistSongs = new Map();
    let parsedRows = 0;
    let lastRows = -1;
    let stuck = 0;
    let metaWait = 0;
    let lastProgressPush = 0;
    const deadline = Date.now() + 20 * 60 * 1000;
    for (let guard = 0; guard < 5000; guard++) {
      if (likedCatalogRun !== jobState.id) throw new Error('Catalog stopped.');
      if (!isLikedPage()) throw new Error('The Liked Music page closed.');
      const shelf = getVisiblePlaylistShelf('LM');
      if (!shelf) {
        await sleep(250);
        continue;
      }
      const rows = playlistLoadedRowCount(shelf);
      if (rows < parsedRows) {
        parsedRows = 0;
        playlistSongs.clear();
      }
      if (rows > parsedRows) parsedRows = appendPlaylistSongs(shelf, playlistSongs, parsedRows);
      const meta = playlistShelfMeta(shelf);
      const headerTotal = getPlaylistTotal();
      if (headerTotal) total = headerTotal;
      if (Date.now() - lastProgressPush > 500) {
        lastProgressPush = Date.now();
        await save({ loaded: playlistSongs.size, total: total || 0 });
      }
      if (total > 0 && rows >= total) break;
      let hasContinuation = meta.hasContinuation;
      if (!meta.known) {
        if (total > 0 && rows < total) {
          hasContinuation = true;
        } else if (metaWait < 12) {
          metaWait++;
          await sleep(250);
          continue;
        }
      }
      metaWait = 0;
      if (!hasContinuation) {
        if (meta.known) break;
        if (rows === lastRows) break;
        lastRows = rows;
        await sleep(300);
        continue;
      }
      lastRows = rows;
      if (Date.now() > deadline) throw new Error('Liked Music took too long to load all songs.');
      if (se) se.scrollTop = se.scrollHeight;
      let grew = false;
      for (let wait = 0; wait < 40; wait++) {
        await sleep(300);
        if (likedCatalogRun !== jobState.id) throw new Error('Catalog stopped.');
        const nextShelf = getVisiblePlaylistShelf('LM');
        if (!nextShelf) continue;
        const nextRows = playlistLoadedRowCount(nextShelf);
        const nextMeta = playlistShelfMeta(nextShelf);
        const continuationEnded = meta.known && nextMeta.known && !nextMeta.hasContinuation;
        const tokenChanged = meta.known && nextMeta.known && nextMeta.token !== meta.token;
        if (nextRows > rows || continuationEnded || tokenChanged) {
          grew = true;
          break;
        }
        if (wait % 8 === 7) await save({ loaded: playlistSongs.size, total: total || 0 });
      }
      if (grew) {
        stuck = 0;
        continue;
      }
      stuck++;
      if (stuck >= 2) break;
      if (se) {
        se.scrollTop = Math.max(0, se.scrollHeight - se.clientHeight - 250);
        await sleep(200);
        se.scrollTop = se.scrollHeight;
      }
    }
    return { songs: Array.from(playlistSongs.values()), total: total || playlistSongs.size };
  }

  async function runLikedCatalog(job) {
    if (likedCatalogRun) return;
    likedCatalogRun = job.id;
    setBridgePaused(true);
    const state = Object.assign({}, job);
    const save = async function (patch) {
      Object.assign(state, patch || {});
      state.updatedAt = Date.now();
      await localSet({ [LIKED_JOB_KEY]: state });
    };
    try {
      if (!isLikedPage()) {
        if (state.stage === 'loading') throw new Error('The Liked Music page closed.');
        await save({ stage: 'navigating' });
        location.assign(LIKED_PLAYLIST_URL);
        return;
      }
      const targetSort = LIKED_CATALOG_SORT;
      const dropdown = await waitForSortDropdown(20000);
      if (!dropdown) throw new Error('Could not find the Sort menu on Liked Music.');
      await save({});
      const sortState = await getSortState();
      if (!sortState.ok || !sortState.label) {
        throw new Error(sortState.error || 'Could not read the current Sort setting.');
      }
      if (sortState.label.toLowerCase() !== targetSort.toLowerCase()) {
        if ((state.sortAttempts || 0) >= 2) {
          throw new Error('Could not set Sort to ' + targetSort + ' (it is still ' + sortState.label + ').');
        }
        await save({
          stage: 'sorting',
          sortFrom: sortState.label,
          sortTarget: targetSort,
          sortAttempts: (state.sortAttempts || 0) + 1
        });
        const changed = await setSortOptionByLabel(targetSort);
        if (!changed.ok) throw new Error(changed.error || 'Could not set Sort to ' + targetSort + '.');
        await save({ stage: 'reloading' });
        await sleep(250);
        location.reload();
        return;
      }
      await save({
        stage: 'loading',
        sortLabel: sortState.label,
        loaded: 0,
        total: getPlaylistTotal() || pageSongCountForButton(currentPageInfo())
      });
      const loaded = await loadAllLikedSongs(state, save);
      if (!loaded.songs.length) throw new Error('No songs were found in Liked Music.');
      await save({ stage: 'saving', loaded: loaded.songs.length, total: loaded.total || loaded.songs.length });
      const songs = [];
      const seen = new Set();
      for (const raw of loaded.songs) {
        const song = normalizeSong(raw);
        if (!song || seen.has(song.key)) continue;
        seen.add(song.key);
        songs.push({
          key: song.key,
          videoId: song.videoId,
          title: song.title,
          artist: song.artist,
          album: song.album,
          duration: song.duration,
          kind: song.kind
        });
      }
      if (!songs.length) throw new Error('No songs were found in Liked Music.');
      const catalog = {
        version: 2,
        source: 'liked',
        sort: state.sortLabel || targetSort,
        sortBefore: state.sortFrom || '',
        listedCount: Number(loaded.total) || songs.length,
        count: songs.length,
        updatedAt: Date.now(),
        songs: songs
      };
      const saved = await localSet({ [LIKED_CATALOG_KEY]: catalog });
      if (!saved) throw new Error('Could not save liked songs in extension storage.');
      await save({
        stage: 'matching',
        loaded: songs.length,
        total: songs.length
      });
      const matchResponse = await sendMessage({ type: 'matchLikedCatalog' });
      if (matchResponse && !matchResponse.ok &&
        (matchResponse.code === 'unauthorized' || matchResponse.code === 'not_signed_in')) {
        handleSignedOut(matchResponse.error || 'Sign in to Downtify again.');
      }
      const restoreSort = typeof state.sortFrom === 'string' && state.sortFrom &&
        state.sortFrom.toLowerCase() !== targetSort.toLowerCase() ? state.sortFrom : '';
      let sortRestoreError = '';
      if (restoreSort) {
        await save({ stage: 'restoring' });
        const restored = await setSortOptionByLabel(restoreSort);
        if (!restored.ok) {
          sortRestoreError = restored.error || ('Could not set Sort back to ' + restoreSort + '.');
        }
      }
      await save({
        status: 'done',
        stage: 'done',
        loaded: songs.length,
        total: songs.length,
        finishedAt: Date.now(),
        sortRestored: restoreSort && !sortRestoreError ? restoreSort : '',
        sortRestoreError: sortRestoreError,
        error: ''
      });
      if (restoreSort && !sortRestoreError) {
        await sleep(250);
        location.reload();
        return;
      }
    } catch (err) {
      await save({
        status: 'error',
        stage: 'error',
        error: err && err.message ? err.message : 'Could not catalog Liked Music.'
      });
    } finally {
      setBridgePaused(false);
      if (likedCatalogRun === state.id) likedCatalogRun = null;
    }
  }

  async function resumeLikedCatalog() {
    if (likedCatalogRun) return;
    let data;
    try { data = await localGet(LIKED_JOB_KEY); } catch (err) { return; }
    const job = data && data[LIKED_JOB_KEY];
    if (!job || job.status !== 'running') return;
    const age = Date.now() - (Number(job.updatedAt) || 0);
    if (age > JOB_STALE_MS) return;
    if (!isLikedPage()) {
      if (job.stage === 'starting' || job.stage === 'navigating') {
        location.assign(LIKED_PLAYLIST_URL);
      }
      return;
    }
    runLikedCatalog(job);
  }

  function loadedLikedSongsForSync() {
    if (!isLikedPage()) return [];
    const shelf = getVisiblePlaylistShelf('LM');
    if (!shelf) return [];
    const songs = collectPlaylistSongs(shelf);
    return songs.map(function (song) {
      return {
        key: song.key,
        videoId: song.videoId,
        title: song.title,
        artist: song.artist,
        duration: song.duration,
        kind: song.kind
      };
    });
  }

  function scheduleLikedSync(delay) {
    if (likedSyncTimer) {
      clearTimeout(likedSyncTimer);
      likedSyncTimer = null;
    }
    likedSyncTimer = setTimeout(function () {
      likedSyncTimer = null;
      runLikedSyncCheck();
    }, typeof delay === 'number' ? delay : 1500);
  }

  async function setLikedSyncBlocked(label) {
    const next = label || '';
    if (likedSyncBlockedWritten && next === likedSyncBlockedLabel) return;
    likedSyncBlockedLabel = next;
    likedSyncBlockedWritten = true;
    await localSet({ likedSyncBlocked: next });
  }

  async function readSyncSortState(allowOpen) {
    const dropdown = findSortDropdown();
    if (dropdown) {
      const state = readSortStateNow(dropdown);
      if (state.found && state.label) return { ok: true, label: state.label };
    }
    if (!allowOpen) return { ok: false, label: '' };
    return await getSortState();
  }

  // Sync queues and downloads songs in the background. Apply those results to
  // the on-page states so the badges match the work that was done.
  function applySyncDownloads(downloads) {
    if (!Array.isArray(downloads) || !downloads.length) return;
    let changed = false;
    const now = Date.now();
    for (const item of downloads) {
      if (!item || !item.key) continue;
      const state = states.get(item.key);
      if (!state) continue;
      const previous = cacheByKey.get(item.key) || null;
      if (item.state === 'owned') {
        state.status = 'owned';
        state.file = item.file || '';
        state.match = 'already_in_library';
        state.checking = false;
        state.rechecking = false;
        state.cached = false;
        state.jobId = '';
        state.progress = 0;
        state.missingPolls = 0;
        state.reconciling = false;
        state.error = '';
        rememberCacheEntry(item.key, {
          state: 'owned',
          file: state.file,
          match: 'already_in_library',
          libraryTitle: (previous && previous.libraryTitle) || '',
          libraryArtist: (previous && previous.libraryArtist) || '',
          checkedAt: (previous && previous.checkedAt) || now,
          updatedAt: now,
          job: null
        });
        changed = true;
      } else if (item.state === 'queued') {
        if (state.status === 'owned') continue;
        state.status = 'queued';
        state.jobId = item.jobId || '';
        state.progress = 0;
        state.error = '';
        state.rechecking = false;
        state.cached = false;
        state.missingPolls = 0;
        state.reconciling = false;
        rememberCacheEntry(item.key, {
          state: 'missing',
          file: '',
          match: '',
          libraryTitle: '',
          libraryArtist: '',
          checkedAt: (previous && previous.checkedAt) || now,
          updatedAt: now,
          job: {
            status: 'queued',
            jobId: item.jobId || '',
            progress: 0,
            since: now
          }
        });
        changed = true;
      }
    }
    if (changed) {
      updateAllButtons();
      updatePanel();
      ensureQueuePoll();
    }
  }

  async function runLikedSyncCheck() {
    if (likedSyncRunning) return;
    if (!isLikedPage()) return;
    if (bulkIsBusy() || likedCatalogRun) return;
    if (!configLoaded || !config.signedIn) return;
    let data;
    try { data = await localGet(LIKED_SYNC_ENABLED_KEY); } catch (err) { return; }
    if (!data || !data[LIKED_SYNC_ENABLED_KEY]) {
      await setLikedSyncBlocked('');
      return;
    }
    // Sync reverses the loaded rows itself, so the page must be Newest first.
    // Do not change the sort here; wait until the user sets it.
    const allowOpen = Date.now() - likedSyncSortCheckedAt > 30000;
    if (allowOpen) likedSyncSortCheckedAt = Date.now();
    const sortState = await readSyncSortState(allowOpen);
    if (!sortState.ok || !sortState.label) {
      if (allowOpen) await setLikedSyncBlocked('unknown');
      scheduleLikedSync(5000);
      return;
    }
    if (sortState.label.toLowerCase() !== 'newest first') {
      await setLikedSyncBlocked(sortState.label);
      scheduleLikedSync(5000);
      return;
    }
    await setLikedSyncBlocked('');
    const songs = loadedLikedSongsForSync();
    if (!songs.length) return;
    likedSyncRunning = true;
    try {
      const response = await sendMessage({ type: 'syncLikes', songs: songs });
      if (!response || !response.ok) {
        if (response && (response.code === 'unauthorized' || response.code === 'not_signed_in')) {
          handleSignedOut(response.error || 'Sign in to Downtify again.');
          return;
        }
        scheduleLikedSync(30000);
        return;
      }
      if (response.disabled) return;
      applySyncDownloads(response.downloads);
      if (response.waiting) scheduleLikedSync(15000);
    } finally {
      likedSyncRunning = false;
    }
  }

  function buildPanel() {
    if (document.getElementById('dtym-panel-host')) return;
    const host = document.createElement('div');
    host.id = 'dtym-panel-host';
    const shadow = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = PANEL_CSS;
    shadow.appendChild(style);

    const wrap = makeEl('div', 'panel collapsed');
    const head = makeEl('div', 'head');
    const logo = document.createElement('img');
    logo.className = 'logo';
    logo.width = 28;
    logo.height = 28;
    logo.alt = '';
    logo.setAttribute('aria-hidden', 'true');
    logo.src = (typeof chrome !== 'undefined' && chrome.runtime && typeof chrome.runtime.getURL === 'function')
      ? chrome.runtime.getURL('icons/icon128.png')
      : 'icons/icon128.png';
    const titles = makeEl('div', 'titles');
    const title = makeEl('div', 'title', 'Downtify');
    const summary = makeEl('div', 'summary', 'Starting…');
    summary.setAttribute('aria-live', 'polite');
    titles.append(title, summary);
    const dot = makeEl('span', 'dot');
    const collapse = makeEl('button', 'collapse', '+');
    collapse.type = 'button';
    collapse.title = 'Expand Downtify panel';
    collapse.setAttribute('aria-label', 'Expand Downtify panel');
    collapse.setAttribute('aria-expanded', 'false');
    head.append(logo, titles, dot, collapse);

    const body = makeEl('div', 'body');
    const note = makeEl('div', 'note', '');
    note.setAttribute('aria-live', 'polite');
    note.hidden = true;
    const actions = makeEl('div', 'actions');
    const downloadAll = makeEl('button', 'btn primary wide', 'Download All Missing');
    downloadAll.type = 'button';
    downloadAll.hidden = true;
    downloadAll.title = 'Check every song on this page and queue the missing songs in Downtify.';
    const monitor = makeEl('button', 'btn', 'Monitor');
    monitor.type = 'button';
    monitor.hidden = true;
    const recheck = makeEl('button', 'btn', 'Recheck');
    recheck.type = 'button';
    const signin = makeEl('button', 'btn primary', 'Sign in');
    signin.type = 'button';
    const settings = makeEl('button', 'btn', 'Settings');
    settings.type = 'button';
    actions.append(downloadAll, monitor, recheck, signin, settings);

    const monitorOptions = makeEl('div', 'monitor-options');
    monitorOptions.hidden = true;
    const monitorOptionsTitle = makeEl('div', 'monitor-options-title', 'Artist monitor');
    const newOnlyLabel = makeEl('label', 'monitor-check');
    const monitorNewOnly = makeEl('input');
    monitorNewOnly.type = 'checkbox';
    newOnlyLabel.append(monitorNewOnly, makeEl('span', '', 'New releases only'));
    const newOnlyHelp = makeEl('div', 'monitor-help', 'Skip music that is already out. Download only new releases.');
    const typesLabel = makeEl('div', 'monitor-help monitor-types-label', 'Download:');
    const typesRow = makeEl('div', 'monitor-types');
    const monitorTypes = {};
    for (const entry of [['album', 'Albums'], ['single', 'Singles'], ['ep', 'EPs']]) {
      const type = entry[0];
      const typeLabel = makeEl('label', 'monitor-type');
      const checkbox = makeEl('input');
      checkbox.type = 'checkbox';
      checkbox.dataset.monitorType = type;
      typeLabel.append(checkbox, makeEl('span', '', entry[1]));
      typesRow.appendChild(typeLabel);
      monitorTypes[type] = checkbox;
    }
    const monitorErrorEl = makeEl('div', 'monitor-options-error', '');
    monitorErrorEl.hidden = true;
    const optionActions = makeEl('div', 'actions');
    const monitorStart = makeEl('button', 'btn primary', 'Start monitor');
    monitorStart.type = 'button';
    const monitorCancel = makeEl('button', 'btn', 'Cancel');
    monitorCancel.type = 'button';
    optionActions.append(monitorStart, monitorCancel);
    monitorOptions.append(
      monitorOptionsTitle, newOnlyLabel, newOnlyHelp,
      typesLabel, typesRow, monitorErrorEl, optionActions
    );
    body.append(note, actions, monitorOptions);
    wrap.append(head, body);
    shadow.appendChild(wrap);
    (document.documentElement || document.body).appendChild(host);

    panel = {
      host: host,
      shadow: shadow,
      wrap: wrap,
      summary: summary,
      note: note,
      dot: dot,
      downloadAll: downloadAll,
      monitor: monitor,
      monitorOptions: monitorOptions,
      monitorNewOnly: monitorNewOnly,
      monitorTypes: monitorTypes,
      monitorOptionsError: monitorErrorEl,
      monitorStart: monitorStart,
      monitorCancel: monitorCancel,
      recheck: recheck,
      signin: signin,
      settings: settings,
      collapse: collapse
    };

    collapse.addEventListener('click', function (event) {
      event.preventDefault();
      event.stopPropagation();
      panelCollapsed = !panelCollapsed;
      wrap.classList.toggle('collapsed', panelCollapsed);
      collapse.textContent = panelCollapsed ? '+' : '–';
      collapse.title = panelCollapsed ? 'Expand Downtify panel' : 'Collapse Downtify panel';
      collapse.setAttribute('aria-label', collapse.title);
      collapse.setAttribute('aria-expanded', String(!panelCollapsed));
      updatePanelPosition();
    });
    downloadAll.addEventListener('click', function (event) {
      event.preventDefault();
      event.stopPropagation();
      onDownloadAllClick();
    });
    monitor.addEventListener('click', function (event) {
      event.preventDefault();
      event.stopPropagation();
      onMonitorClick();
    });
    monitorNewOnly.addEventListener('change', function () {
      monitorOptionNewOnly = !!monitorNewOnly.checked;
      monitorOptionsError = '';
      syncMonitorOptionsUi();
    });
    for (const type of Object.keys(monitorTypes)) {
      monitorTypes[type].addEventListener('change', function () {
        monitorOptionTypes[type] = !!monitorTypes[type].checked;
        monitorOptionsError = '';
        syncMonitorOptionsUi();
      });
    }
    monitorStart.addEventListener('click', function (event) {
      event.preventDefault();
      event.stopPropagation();
      onMonitorStartClick();
    });
    monitorCancel.addEventListener('click', function (event) {
      event.preventDefault();
      event.stopPropagation();
      monitorOptionsOpen = false;
      monitorOptionsError = '';
      updatePanel();
    });
    recheck.addEventListener('click', function (event) {
      event.preventDefault();
      event.stopPropagation();
      refreshAll(true);
    });
    signin.addEventListener('click', function (event) {
      event.preventDefault();
      event.stopPropagation();
      openOptions();
    });
    settings.addEventListener('click', function (event) {
      event.preventDefault();
      event.stopPropagation();
      openOptions();
    });
  }

  function badgeMeta(state) {
    const song = state.song || {};
    const label = song.title ? '"' + song.title + '"' + (song.artist ? ' by ' + song.artist : '') : 'this song';
    const recheck = state.rechecking ? ' (rechecking saved result…)' : '';
    switch (state.status) {
      case 'owned': {
        const file = state.file ? ' (' + state.file + ')' : '';
        const text = 'In your Downtify library' + file + recheck;
        return { icon: 'check', cls: 'owned', label: text, title: text, actionable: false };
      }
      case 'missing':
        return {
          icon: 'download',
          cls: 'missing',
          label: 'Download ' + label + ' with Downtify' + recheck,
          title: 'Download with Downtify: ' + label + recheck,
          actionable: true
        };
      case 'working':
        return { icon: 'spinner', cls: 'working', label: 'Sending to Downtify…', title: 'Sending to Downtify…', actionable: false };
      case 'queued':
        return { icon: 'clock', cls: 'queued', label: 'Queued in Downtify', title: 'Queued in Downtify. Waiting for a download slot.', actionable: false };
      case 'downloading': {
        const pct = Math.round(Number(state.progress) || 0);
        const text = pct > 0 ? 'Downloading in Downtify… ' + pct + '%' : 'Downloading in Downtify…';
        return { icon: 'spinner', cls: 'downloading', label: text, title: text, actionable: false };
      }
      case 'error': {
        const text = 'Download failed: ' + (state.error || 'unknown error') + '. Click to try again.';
        return { icon: 'retry', cls: 'error', label: text, title: text, actionable: true };
      }
      case 'checkerror': {
        const text = 'Could not check your library: ' + (state.error || 'unknown error') + '. Click to retry.';
        return { icon: 'retry', cls: 'checkerror', label: text, title: text, actionable: true };
      }
      case 'signedout':
        return { icon: 'lock', cls: 'signedout', label: 'Sign in to Downtify to check songs', title: 'Sign in to Downtify to check songs', actionable: true };
      default:
        return { icon: 'spinner', cls: 'checking', label: 'Checking your Downtify library…', title: 'Checking your Downtify library…', actionable: false };
    }
  }

  function applyBadge(btn, state) {
    if (!btn || !state) return;
    const meta = badgeMeta(state);
    const song = state.song || {};
    const key = song.key || '';
    if (btn.dataset.dtymKey !== key) btn.dataset.dtymKey = key;
    if (btn.dataset.state !== state.status) btn.dataset.state = state.status;
    if (btn.dataset.icon !== meta.icon) {
      btn.replaceChildren(makeIcon(meta.icon));
      btn.dataset.icon = meta.icon;
    }
    const fallback = btn.dataset.fallback === '1' ? ' dtym-thumb-btn--fallback' : '';
    const variant = btn.dataset.variant === 'compact' ? ' dtym-thumb-btn--compact' :
      (btn.dataset.variant === 'card' ? ' dtym-thumb-btn--card' : '');
    const recheck = state.rechecking ? ' dtym-rechecking' : '';
    const className = 'dtym-thumb-btn dtym-state-' + meta.cls + fallback + variant + recheck;
    if (btn.className !== className) btn.className = className;
    if (btn.title !== meta.title) btn.title = meta.title;
    if (btn.getAttribute('aria-label') !== meta.label) btn.setAttribute('aria-label', meta.label);
    const actionable = meta.actionable ? 'true' : 'false';
    if (btn.dataset.actionable !== actionable) btn.dataset.actionable = actionable;
    const rechecking = state.rechecking ? 'true' : 'false';
    if (btn.dataset.rechecking !== rechecking) btn.dataset.rechecking = rechecking;
    const source = state.cached ? 'cache' : 'live';
    if (btn.dataset.source !== source) btn.dataset.source = source;
  }

  // Quick download icon in the row hover area. It sits left of the Like
  // button, outside the menu flow, so the existing icon positions do not move.
  function quickDownloadMeta(state) {
    if (!state) return null;
    if (state.status !== 'missing' && state.status !== 'error') return null;
    const meta = badgeMeta(state);
    return { icon: meta.icon || 'download', label: meta.label, title: meta.title || meta.label };
  }

  function trackHoverButton(key, btn) {
    if (!key || !btn) return;
    let set = hoverButtonsByKey.get(key);
    if (!set) {
      set = new Set();
      hoverButtonsByKey.set(key, set);
    }
    set.add(btn);
  }

  function untrackHoverButton(btn) {
    if (!btn || !btn.dataset) return;
    const key = btn.dataset.dtymHoverKey || '';
    const set = key ? hoverButtonsByKey.get(key) : null;
    if (!set) return;
    set.delete(btn);
    if (!set.size) hoverButtonsByKey.delete(key);
  }

  function hoverRowForButton(btn) {
    try {
      return btn && btn.closest
        ? btn.closest('ytmusic-responsive-list-item-renderer, ytmusic-music-responsive-list-item-renderer')
        : null;
    } catch (err) {
      return null;
    }
  }

  function setHoverRowReady(btn, ready) {
    const row = hoverRowForButton(btn);
    if (!row || !row.classList) return;
    if (ready) row.classList.add('dtym-hover-ready');
    else row.classList.remove('dtym-hover-ready');
  }

  function applyHoverButton(btn, state) {
    if (!btn || !state) return;
    const song = state.song || {};
    const key = song.key || btn.dataset.dtymHoverKey || '';
    const meta = quickDownloadMeta(state);
    if (!meta) {
      if (btn.dataset.state !== '') btn.dataset.state = '';
      if (!btn.hidden) btn.hidden = true;
      setHoverRowReady(btn, false);
      return;
    }
    if (btn.dataset.dtymHoverKey !== key) btn.dataset.dtymHoverKey = key;
    if (btn.dataset.state !== state.status) btn.dataset.state = state.status;
    if (btn.dataset.icon !== meta.icon) {
      btn.replaceChildren(makeIcon(meta.icon));
      btn.dataset.icon = meta.icon;
    }
    if (btn.title !== meta.title) btn.title = meta.title;
    if (btn.getAttribute('aria-label') !== meta.label) btn.setAttribute('aria-label', meta.label);
    if (btn.hidden) btn.hidden = false;
    setHoverRowReady(btn, true);
  }

  function createHoverButton(row, key) {
    if (!row) return null;
    let menu = null;
    let top = null;
    let like = null;
    try {
      menu = row.querySelector('ytmusic-menu-renderer');
      if (!menu) return null;
      top = menu.querySelector('#top-level-buttons');
      if (!top) return null;
      like = top.querySelector('ytmusic-like-button-renderer');
    } catch (err) {
      return null;
    }
    if (!like || like.parentNode !== top) return null;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'dtym-hover-btn';
    btn.dataset.dtymHoverBtn = '1';
    btn.dataset.dtymHoverKey = key;
    btn.dataset.icon = '';
    btn.hidden = true;
    btn.addEventListener('click', function (event) {
      event.preventDefault();
      event.stopPropagation();
      if (event.stopImmediatePropagation) event.stopImmediatePropagation();
      const currentKey = btn.dataset.dtymHoverKey || '';
      if (currentKey) onBadgeClick(currentKey);
    });
    const stop = function (event) { event.stopPropagation(); };
    for (const name of ['pointerdown', 'mousedown', 'mouseup', 'pointerup', 'touchstart', 'touchend']) {
      btn.addEventListener(name, stop, { passive: true });
    }
    menu.classList.add('dtym-hover-menu');
    menu.insertBefore(btn, top);
    return btn;
  }

  function removeHoverButton(btn) {
    if (!btn) return;
    untrackHoverButton(btn);
    setHoverRowReady(btn, false);
    const menu = btn.parentElement;
    btn.remove();
    if (menu && menu.classList) {
      let hasOther = false;
      try { hasOther = !!menu.querySelector('.dtym-hover-btn[data-dtym-hover-btn="1"]'); } catch (err) { hasOther = false; }
      if (!hasOther) menu.classList.remove('dtym-hover-menu');
    }
  }

  function syncHoverButtonForRow(row, key, state, wanted) {
    let btn = null;
    try { btn = row.querySelector('.dtym-hover-btn[data-dtym-hover-btn="1"]'); } catch (err) { btn = null; }
    if (!wanted) {
      if (btn) removeHoverButton(btn);
      if (row.classList) row.classList.remove('dtym-hover-ready');
      return;
    }
    let menu = null;
    try { menu = row.querySelector('ytmusic-menu-renderer'); } catch (err) { menu = null; }
    if (btn && (btn.dataset.dtymHoverKey !== key || btn.parentElement !== menu)) {
      removeHoverButton(btn);
      btn = null;
    }
    if (!btn) {
      btn = createHoverButton(row, key);
      if (btn) trackHoverButton(key, btn);
    }
    if (btn) {
      applyHoverButton(btn, state);
      return;
    }
    if (row.classList) row.classList.remove('dtym-hover-ready');
    if (menu && menu.classList) menu.classList.remove('dtym-hover-menu');
  }

  function makeMenuIcon(name) {
    const svg = makeIcon(name);
    svg.setAttribute('width', '18');
    svg.setAttribute('height', '18');
    svg.setAttribute('class', (name === 'spinner' ? 'dtym-spin ' : '') + 'dtym-menu-svg');
    svg.setAttribute('style', 'display: block; width: 100%; height: 100%');
    return svg;
  }

  function menuMeta(state) {
    const song = state.song || {};
    const name = song.title ? '"' + song.title + '"' : 'this song';
    const pct = Math.round(Number(state.progress) || 0);
    switch (state.status) {
      case 'owned':
        return {
          icon: 'check',
          cls: 'owned',
          label: 'Downloaded in Downtify',
          detail: 'In your Downtify library' + (state.file ? ' (' + state.file + ')' : ''),
          actionable: false
        };
      case 'missing':
        return {
          icon: 'download',
          cls: 'missing',
          label: 'Download with Downtify',
          detail: 'Download ' + name + ' with Downtify',
          actionable: true
        };
      case 'working':
        return { icon: 'spinner', cls: 'working', label: 'Sending to Downtify…', detail: 'Sending to Downtify…', actionable: false };
      case 'queued':
        return { icon: 'clock', cls: 'queued', label: 'Queued in Downtify', detail: 'Queued in Downtify. Waiting for a download slot.', actionable: false };
      case 'downloading':
        return {
          icon: 'spinner',
          cls: 'downloading',
          label: pct > 0 ? 'Downloading in Downtify… ' + pct + '%' : 'Downloading in Downtify…',
          detail: 'Downloading in Downtify…',
          actionable: false
        };
      case 'error':
        return { icon: 'retry', cls: 'error', label: 'Retry Downtify download', detail: 'Download failed: ' + (state.error || 'unknown error'), actionable: true };
      case 'checkerror':
        return { icon: 'retry', cls: 'checkerror', label: 'Retry Downtify check', detail: 'Could not check your Downtify library', actionable: true };
      case 'signedout':
        return { icon: 'lock', cls: 'signedout', label: 'Sign in to Downtify', detail: 'Sign in to Downtify to download this song', actionable: true };
      default:
        return { icon: 'spinner', cls: 'checking', label: 'Checking Downtify…', detail: 'Checking your Downtify library…', actionable: false };
    }
  }

  function patchDownloadMenu(renderer, key, state) {
    const primary = renderer.querySelector('#primary-entry') || renderer.querySelector('tp-yt-paper-item');
    if (!primary) return;
    if (renderer.dataset.dtymMenuBound !== '1') {
      renderer.dataset.dtymMenuBound = '1';
      renderer.addEventListener('click', onMenuDownloadActivate, true);
      renderer.addEventListener('keydown', onMenuDownloadKey, true);
    }
    renderer.dataset.dtymMenuKey = key;

    const meta = menuMeta(state);
    const classes = 'dtym-menu-item dtym-menu-' + meta.cls + (meta.actionable ? ' dtym-menu-actionable' : ' dtym-menu-disabled');
    if (renderer.dataset.dtymMenuClasses !== classes || !renderer.classList.contains('dtym-menu-item')) {
      if (renderer.dataset.dtymMenuClasses) {
        for (const name of renderer.dataset.dtymMenuClasses.split(' ')) {
          if (name) renderer.classList.remove(name);
        }
      }
      for (const name of classes.split(' ')) renderer.classList.add(name);
      renderer.dataset.dtymMenuClasses = classes;
    }

    const iconEl = primary.querySelector('.primary-entry-icon');
    if (iconEl) {
      const holder = iconEl.querySelector('.yt-icon-shape > div') || iconEl;
      const currentIcon = iconEl.dataset.dtymMenuIcon === meta.icon && holder.querySelector('svg.dtym-menu-svg');
      if (!currentIcon) {
        holder.replaceChildren(makeMenuIcon(meta.icon));
        iconEl.dataset.dtymMenuIcon = meta.icon;
      }
    } else {
      let iconHost = primary.querySelector('.dtym-menu-icon');
      if (!iconHost) {
        iconHost = makeEl('span', 'dtym-menu-icon');
        iconHost.style.cssText = 'display:inline-flex;width:18px;height:18px;flex:none;margin-right:16px;color:#3ea6ff';
        primary.insertBefore(iconHost, primary.firstChild);
      }
      if (iconHost.dataset.dtymMenuIcon !== meta.icon) {
        iconHost.replaceChildren(makeMenuIcon(meta.icon));
        iconHost.dataset.dtymMenuIcon = meta.icon;
      }
    }

    const labelEl = primary.querySelector('yt-formatted-string');
    if (labelEl && labelEl.textContent !== meta.label) labelEl.textContent = meta.label;

    const badge = primary.querySelector('.primary-entry-badge-icon');
    if (badge && badge.style.display !== 'none') badge.style.display = 'none';
    const secondary = renderer.querySelector('#secondary-entry');
    if (secondary && !secondary.hasAttribute('hidden')) secondary.setAttribute('hidden', '');

    const aria = meta.detail || meta.label;
    if (renderer.getAttribute('aria-label') !== aria) renderer.setAttribute('aria-label', aria);
    if (primary.getAttribute('aria-label') !== aria) primary.setAttribute('aria-label', aria);
    const disabled = meta.actionable ? 'false' : 'true';
    if (renderer.getAttribute('aria-disabled') !== disabled) renderer.setAttribute('aria-disabled', disabled);
    if (primary.getAttribute('aria-disabled') !== disabled) primary.setAttribute('aria-disabled', disabled);
    renderer.dataset.dtymMenuState = meta.cls;
  }

  function songFromMenuDom(videoId, key) {
    if (!videoId) return null;
    let song = null;
    let hasLink = false;
    try {
      const links = document.querySelectorAll('a[href*="watch?v=' + videoId + '"]');
      hasLink = links.length > 0;
      for (const link of links) {
        const row = link.closest(parser.ROW_SELECTOR);
        if (!row) continue;
        const tag = String(row.tagName || '').toUpperCase();
        if (tag === 'YTMUSIC-TWO-ROW-ITEM-RENDERER' || tag === 'YTMUSIC-CARD-SHELF-RENDERER') {
          song = parser.parseCardDom(row);
        } else if (tag !== 'YTMUSIC-PLAYER-QUEUE-ITEM') {
          song = parser.parseDomRow(row);
        }
        if (song && song.videoId === videoId) break;
        song = null;
      }
    } catch (err) {
      song = null;
    }
    if (!song && !hasLink) {
      // Menus opened from the player bar have no row link. Use the current track.
      try {
        const bar = document.querySelector('ytmusic-player-bar');
        const titleEl = bar && (bar.querySelector('.title') || bar.querySelector('yt-formatted-string.title'));
        const bylineEl = bar && (bar.querySelector('.byline') || bar.querySelector('yt-formatted-string.byline'));
        const title = parser.clean(titleEl ? (titleEl.getAttribute('title') || titleEl.textContent) : '');
        const artist = parser.clean(bylineEl ? bylineEl.textContent : '').split(/[•·]/)[0].trim();
        if (title) song = normalizeSong({ key: key, videoId: videoId, title: title, artist: artist, kind: 'song' });
      } catch (err) {
        song = null;
      }
    }
    return song && song.key === key ? song : null;
  }

  function syncOpenMenus() {
    let popups = [];
    try {
      popups = document.querySelectorAll('ytmusic-menu-popup-renderer');
    } catch (err) {
      return;
    }
    for (const popup of popups) {
      try {
        if (!isRowShown(popup)) continue;
        const renderer = popup.querySelector('ytmusic-menu-service-item-download-renderer');
        if (!renderer) continue;
        let videoId = popup.getAttribute('data-dtym-menu-video') || '';
        if (!videoId) {
          const link = popup.querySelector('a[href*="watch?v="]');
          if (link) videoId = parser.videoIdFromHref(link.getAttribute('href')) || '';
        }
        if (!videoId) continue;
        const key = 'yt:' + videoId;
        let state = states.get(key);
        if (!state || !songsByKey.has(key)) {
          const song = songFromMenuDom(videoId, key);
          if (!song) continue;
          songsByKey.set(key, song);
          if (!state) {
            state = ensureState(key, song);
            if (config.signedIn) {
              const seed = seedStateFromCache(state, cacheByKey.get(key));
              if (seed === 'recheck' || seed === 'none') enqueueLookup([song], matchEpoch);
              else if (seed === 'pending') {
                schedulePendingSync();
                ensureQueuePoll();
              }
            } else {
              state.status = 'signedout';
            }
          } else {
            state.song = Object.assign(state.song || {}, song);
          }
        }
        patchDownloadMenu(renderer, key, state);
      } catch (err) {}
    }
  }

  function closeOpenMenu(renderer) {
    const popup = renderer && renderer.closest ? renderer.closest('ytmusic-menu-popup-renderer') : null;
    const close = popup ? popup.querySelector('#hidden-close-button') : null;
    if (close) {
      try {
        close.click();
        return;
      } catch (err) {}
    }
    try {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    } catch (err) {}
  }

  function performMenuAction(renderer, key) {
    const state = states.get(key);
    if (!state) return;
    const meta = menuMeta(state);
    if (!meta.actionable) return;
    const now = Date.now();
    if (now - menuActionLockedAt < 250) return;
    menuActionLockedAt = now;
    if (state.status === 'signedout') {
      openOptions();
      closeOpenMenu(renderer);
      return;
    }
    if (state.status === 'missing' || state.status === 'error') {
      closeOpenMenu(renderer);
      startDownload(key);
      return;
    }
    if (state.status === 'checkerror') {
      state.status = 'checking';
      state.rechecking = false;
      state.error = '';
      updateKeyButtons(key);
      updatePanel();
      closeOpenMenu(renderer);
      enqueueLookup([state.song], matchEpoch);
    }
  }

  function onMenuDownloadActivate(event) {
    event.preventDefault();
    event.stopPropagation();
    if (event.stopImmediatePropagation) event.stopImmediatePropagation();
    const renderer = event.currentTarget;
    const key = renderer && renderer.dataset ? renderer.dataset.dtymMenuKey : '';
    if (key) performMenuAction(renderer, key);
  }

  function onMenuDownloadKey(event) {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    event.stopPropagation();
    if (event.stopImmediatePropagation) event.stopImmediatePropagation();
    const renderer = event.currentTarget;
    const key = renderer && renderer.dataset ? renderer.dataset.dtymMenuKey : '';
    if (key) performMenuAction(renderer, key);
  }

  function createBadge(row, key) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.dataset.dtymBtn = '1';
    btn.dataset.icon = '';
    btn.dataset.dtymKey = key;
    btn.addEventListener('click', function (event) {
      event.preventDefault();
      event.stopPropagation();
      onBadgeClick(key);
    });
    const stop = function (event) { event.stopPropagation(); };
    for (const name of ['pointerdown', 'mousedown', 'mouseup', 'pointerup', 'touchstart', 'touchend']) {
      btn.addEventListener(name, stop, { passive: true });
    }
    const tag = String(row.tagName || '').toUpperCase();
    let host = null;
    let variant = '';
    if (tag === 'YTMUSIC-CARD-SHELF-RENDERER') {
      host = row.querySelector('.thumbnail-container') || row.querySelector('.thumbnail-link');
      variant = 'card';
    } else if (tag === 'YTMUSIC-TWO-ROW-ITEM-RENDERER') {
      host = row.querySelector('a.image-wrapper') || row.querySelector('.thumbnail-container');
      variant = 'card';
    } else if (tag === 'YTMUSIC-PLAYER-QUEUE-ITEM') {
      host = row.querySelector('.left-items');
      variant = 'compact';
    }
    if (!host) host = row.querySelector('.left-items');
    if (host) {
      if (variant) btn.dataset.variant = variant;
      host.classList.add('dtym-thumb-host');
      if (variant === 'compact') host.classList.add('dtym-thumb-host--open');
      host.appendChild(btn);
    } else if (tag === 'YTMUSIC-CARD-SHELF-RENDERER' || tag === 'YTMUSIC-TWO-ROW-ITEM-RENDERER' || tag === 'YTMUSIC-PLAYER-QUEUE-ITEM') {
      return null;
    } else {
      btn.dataset.fallback = '1';
      row.classList.add('dtym-row-host');
      row.appendChild(btn);
    }
    return btn;
  }

  function ensureState(key, song) {
    let state = states.get(key);
    if (!state) {
      state = { song: song, status: config.signedIn ? 'checking' : 'signedout' };
      states.set(key, state);
    } else if (song) {
      state.song = Object.assign(state.song || {}, song);
    }
    return state;
  }

  function untrackRowButton(row) {
    const info = rowInfo.get(row);
    if (!info) return;
    if (info.btn && info.key) {
      const set = buttonsByKey.get(info.key);
      if (set) {
        set.delete(info.btn);
        if (!set.size) buttonsByKey.delete(info.key);
      }
    }
    rowInfo.delete(row);
  }

  function trackRowButton(row, key, btn) {
    rowInfo.set(row, { key: key, btn: btn });
    if (!btn || !key) return;
    let set = buttonsByKey.get(key);
    if (!set) {
      set = new Set();
      buttonsByKey.set(key, set);
    }
    set.add(btn);
  }

  function applyRowEntries(entries) {
    for (const entry of entries) {
      const row = entry.row;
      const key = entry.key;
      let btn = row.querySelector('.dtym-thumb-btn');
      const info = rowInfo.get(row);
      if (!entry.wanted) {
        if (btn && btn.dataset.dtymBtn === '1') btn.remove();
        if (info) untrackRowButton(row);
        syncHoverButtonForRow(row, key, null, false);
        continue;
      }
      const upToDate = info && info.key === key && btn && btn === info.btn && btn.isConnected && btn.dataset.dtymBtn === '1';
      if (!upToDate) {
        if (info) untrackRowButton(row);
        if (btn && btn.dataset.dtymBtn === '1') btn.remove();
        btn = createBadge(row, key);
        trackRowButton(row, key, btn);
      }
      if (btn) {
        const state = ensureState(key, songsByKey.get(key));
        applyBadge(btn, state);
        syncHoverButtonForRow(row, key, state, true);
      }
    }
  }

  function syncRowsChunk(rows, start, end) {
    // Read layout for this chunk first so badge writes do not force a new
    // layout after each row.
    const entries = [];
    for (let i = start; i < end; i++) {
      const row = rows[i];
      const key = row.getAttribute('data-dtym-key') || '';
      const shown = isRowShown(row);
      entries.push({ row: row, key: key, wanted: shown && !!key && songsByKey.has(key) });
    }
    applyRowEntries(entries);
  }

  function pruneHoverButtons() {
    for (const key of Array.from(hoverButtonsByKey.keys())) {
      const set = hoverButtonsByKey.get(key);
      if (!set) continue;
      for (const btn of Array.from(set)) {
        if (!btn.isConnected) set.delete(btn);
      }
      if (!set.size) hoverButtonsByKey.delete(key);
    }
  }

  function syncRows() {
    const token = ++syncRowsToken;
    let rows = [];
    try { rows = Array.from(document.querySelectorAll(parser.ROW_SELECTOR)); } catch (err) { return; }
    if (rows.length <= 40) {
      syncRowsChunk(rows, 0, rows.length);
      pruneHoverButtons();
      return;
    }
    // Large lists: work in short time slices on idle time so scrolling and
    // page updates do not stall the main thread.
    let index = 0;
    const step = function () {
      if (token !== syncRowsToken) return;
      const started = nowMs();
      while (index < rows.length) {
        const end = Math.min(rows.length, index + 20);
        syncRowsChunk(rows, index, end);
        index = end;
        if (nowMs() - started > 6) break;
      }
      if (index < rows.length) {
        scheduleIdle(step, 120);
        return;
      }
      pruneHoverButtons();
    };
    scheduleIdle(step, 120);
  }

  function updateKeyButtons(key) {
    const state = states.get(key);
    if (!state) return;
    const set = buttonsByKey.get(key);
    if (set) {
      for (const btn of Array.from(set)) {
        if (!btn.isConnected) {
          set.delete(btn);
          continue;
        }
        applyBadge(btn, state);
      }
      if (!set.size) buttonsByKey.delete(key);
    }
    const hoverSet = hoverButtonsByKey.get(key);
    if (hoverSet) {
      for (const btn of Array.from(hoverSet)) {
        if (!btn.isConnected) {
          hoverSet.delete(btn);
          continue;
        }
        applyHoverButton(btn, state);
      }
      if (!hoverSet.size) hoverButtonsByKey.delete(key);
    }
  }

  function updateKeysButtons(songs) {
    const seen = new Set();
    for (const song of songs || []) {
      const key = song && song.key ? song.key : String(song || '');
      if (!key || seen.has(key)) continue;
      seen.add(key);
      updateKeyButtons(key);
    }
  }

  function updateAllButtons() {
    for (const key of Array.from(buttonsByKey.keys())) updateKeyButtons(key);
    for (const key of Array.from(hoverButtonsByKey.keys())) updateKeyButtons(key);
  }

  function isRowShown(row) {
    if (!row || !row.isConnected) return false;
    const rect = row.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const style = window.getComputedStyle(row);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    if (row.closest && row.closest('[aria-hidden="true"], [hidden]')) return false;
    return true;
  }

  function watchGuide() {
    if (typeof ResizeObserver !== 'function') return;
    let guide = null;
    try {
      guide = document.querySelector('ytmusic-guide-renderer');
    } catch (err) {}
    if (!guide || guide === observedGuide) return;
    if (guideObserver) guideObserver.disconnect();
    observedGuide = guide;
    try {
      guideObserver = new ResizeObserver(function () { updatePanelPosition(); });
      guideObserver.observe(guide);
    } catch (err) {
      guideObserver = null;
    }
  }

  function updatePanelPosition() {
    if (!panel || !panel.host) return;
    watchGuide();
    let left = 16;
    try {
      if (window.innerWidth >= 900) {
        const guide = document.querySelector('ytmusic-guide-renderer');
        if (guide) {
          const rect = guide.getBoundingClientRect();
          const style = window.getComputedStyle(guide);
          if (rect.right > 0 && rect.width > 0 && style.display !== 'none' && style.visibility !== 'hidden') {
            left = Math.max(16, Math.round(rect.right) + 12);
          }
        }
      }
    } catch (err) {}
    const host = panel.host;
    const width = Math.round(host.getBoundingClientRect().width) || 0;
    if (width > 0) {
      const maxLeft = Math.max(8, window.innerWidth - width - 8);
      if (left > maxLeft) left = maxLeft;
    }
    if (host.style.left !== left + 'px') host.style.left = left + 'px';
  }

  function syncMonitorOptionsUi(pageInfo) {
    if (!panel || !panel.monitorOptions) return;
    const info = pageInfo || currentPageInfo();
    const show = !!(config.signedIn && monitorOptionsOpen && monitorModeFor(info) === 'api' &&
      info.kind === 'artist' && !isPageMonitored(info) && !bulkIsBusy());
    panel.monitorOptions.hidden = !show;
    if (!show) {
      panel.monitorNewOnly.checked = monitorOptionNewOnly;
      for (const type of ['album', 'single', 'ep']) {
        panel.monitorTypes[type].checked = !!monitorOptionTypes[type];
      }
      return;
    }
    if (panel.monitorNewOnly.checked !== monitorOptionNewOnly) panel.monitorNewOnly.checked = monitorOptionNewOnly;
    let anyType = false;
    for (const type of ['album', 'single', 'ep']) {
      if (panel.monitorTypes[type].checked !== !!monitorOptionTypes[type]) {
        panel.monitorTypes[type].checked = !!monitorOptionTypes[type];
      }
      if (monitorOptionTypes[type]) anyType = true;
      panel.monitorTypes[type].disabled = monitorSubmitting;
    }
    panel.monitorNewOnly.disabled = monitorSubmitting;
    panel.monitorStart.disabled = monitorSubmitting || !anyType;
    panel.monitorStart.textContent = monitorSubmitting ? 'Adding monitor…' : 'Start monitor';
    panel.monitorCancel.disabled = monitorSubmitting;
    let error = '';
    if (!anyType) error = 'Choose at least one release type.';
    if (monitorOptionsError) error = monitorOptionsError;
    panel.monitorOptionsError.textContent = error;
    panel.monitorOptionsError.hidden = !error;
  }

  function queueVisibleStats() {
    if (panelStatsScheduled) return;
    panelStatsScheduled = true;
    scheduleIdle(function () {
      panelStatsScheduled = false;
      runVisibleStats();
    }, 120);
  }

  function runVisibleStats() {
    const token = ++panelStatsToken;
    let rows = [];
    try { rows = Array.from(document.querySelectorAll('[data-dtym-key]')); } catch (err) { rows = []; }
    let index = 0;
    const keys = new Set();
    const step = function () {
      if (token !== panelStatsToken) return;
      const started = nowMs();
      while (index < rows.length) {
        const row = rows[index++];
        if (row && row.isConnected && isRowShown(row)) {
          const key = row.getAttribute('data-dtym-key');
          if (key && songsByKey.has(key)) keys.add(key);
        }
        if ((index % 25) === 0 && nowMs() - started > 6) break;
      }
      if (index < rows.length) {
        scheduleIdle(step, 120);
        return;
      }
      const next = { visibleCount: keys.size, owned: 0, missing: 0, checking: 0, rechecking: 0, active: 0, errors: 0 };
      for (const key of keys) {
        const state = states.get(key);
        if (!state) continue;
        if (state.status === 'owned') {
          next.owned++;
          if (state.rechecking) next.rechecking++;
        } else if (state.status === 'missing') {
          next.missing++;
          if (state.rechecking) next.rechecking++;
        } else if (state.status === 'checking') next.checking++;
        else if (state.status === 'working' || state.status === 'queued' || state.status === 'downloading') next.active++;
        else if (state.status === 'error' || state.status === 'checkerror') next.errors++;
      }
      const prev = panelStats;
      panelStats = next;
      if (prev.visibleCount !== next.visibleCount || prev.owned !== next.owned ||
        prev.missing !== next.missing || prev.checking !== next.checking ||
        prev.rechecking !== next.rechecking || prev.active !== next.active ||
        prev.errors !== next.errors) {
        updatePanel();
      }
    };
    scheduleIdle(step, 120);
  }

  function updatePanel() {
    if (!panel || panelUpdateQueued) return;
    panelUpdateQueued = true;
    scheduleIdle(function () {
      panelUpdateQueued = false;
      renderPanel();
    }, 120);
  }

  function renderPanel() {
    if (!panel) return;
    const pageInfo = currentPageInfo();
    const busy = bulkIsBusy();
    let visibleCount = 0;
    let owned = 0;
    let missing = 0;
    let checking = 0;
    let rechecking = 0;
    let active = 0;
    let errors = 0;
    if (!busy) {
      queueVisibleStats();
      visibleCount = panelStats.visibleCount;
      owned = panelStats.owned;
      missing = panelStats.missing;
      checking = panelStats.checking;
      rechecking = panelStats.rechecking;
      active = panelStats.active;
      errors = panelStats.errors;
    }

    let summary;
    if (!config.signedIn) summary = 'Not signed in';
    else if (busy) {
      if (bulk.phase === 'loading') {
        summary = bulk.total
          ? 'Loading songs… ' + formatCount(bulk.loaded) + ' / ' + formatCount(bulk.total)
          : 'Loading songs… ' + formatCount(bulk.loaded);
      } else if (bulk.phase === 'checking') {
        summary = 'Checking your library… ' + formatCount(bulk.checked) + ' / ' + formatCount(bulk.checkTotal);
      } else {
        summary = 'Queueing downloads… ' + formatCount(Math.min(bulk.queueTotal, bulk.processed)) + ' / ' + formatCount(bulk.queueTotal);
      }
    } else if (!visibleCount) summary = configLoaded ? 'No songs found here' : 'Starting…';
    else {
      const parts = [];
      if (checking) parts.push('Checking ' + checking + '…');
      if (owned) parts.push(owned + ' in library');
      if (missing) parts.push(missing + ' missing');
      if (active) parts.push(active + ' in queue');
      if (errors) parts.push(errors + (errors === 1 ? ' issue' : ' issues'));
      summary = parts.join(' · ') || 'No songs found here';
    }

    let note = '';
    let noteInfo = false;
    if (busy) {
      note = bulk.phase === 'loading'
        ? 'Scrolling down to load every song on this page.'
        : (bulk.phase === 'checking'
          ? 'Checking which songs are already in your Downtify library. Nothing is downloaded yet.'
          : 'Adding only missing songs to the Downtify queue.');
      noteInfo = true;
    } else if (!config.signedIn) note = lastError || 'Sign in with your Downtify account to check songs.';
    else if (lastError) note = lastError;
    else if (bulkNote) {
      note = bulkNote;
      noteInfo = !bulkNoteIsError;
    } else if (errors) note = 'Some checks or downloads failed. Click a red button to retry.';
    else if (rechecking) {
      note = 'Showing saved results. Rechecking ' + rechecking + (rechecking === 1 ? ' song' : ' songs') + '…';
      noteInfo = true;
    } else if (active) {
      note = 'Downloads run in Downtify. Each button changes when its song finishes.';
      noteInfo = true;
    }

    panel.summary.textContent = summary;
    panel.note.className = noteInfo ? 'note note-info' : 'note';
    panel.note.textContent = note;
    panel.note.hidden = !note;
    panel.downloadAll.hidden = pageInfo.kind === 'none';
    panel.downloadAll.disabled = busy;
    if (pageInfo.kind !== 'none') {
      const label = downloadAllButtonLabel(pageInfo);
      if (panel.downloadAll.textContent !== label) panel.downloadAll.textContent = label;
    }
    const monitorMode = monitorModeFor(pageInfo);
    const extOn = monitorMode === 'ext' && !!(monitorState.enabled && monitorState.pageKey === pageInfo.key);
    const apiMonitored = monitorMode === 'api' && isPageMonitored(pageInfo);
    let monitorLabel = 'Monitor';
    let monitorTitle = '';
    let monitorClass = 'btn';
    let monitorDisabled = busy || monitorSubmitting;
    let monitorPressed = false;
    if (monitorMode === 'ext') {
      monitorLabel = extOn ? 'Monitoring' : 'Monitor';
      monitorClass = extOn ? 'btn monitor-on' : 'btn';
      monitorTitle = 'Browser monitor: check this page when you open it and queue missing songs. Used for Liked Music and private playlists.';
      monitorPressed = extOn;
    } else if (monitorMode === 'api') {
      if (!config.signedIn) {
        monitorTitle = 'Sign in to Downtify to set up a server monitor.';
      } else if (apiMonitored) {
        const watch = findPageWatch(pageInfo);
        const paused = !!(watch && watch.enabled === false);
        monitorLabel = '✓ Monitored';
        monitorClass = 'btn monitor-watched';
        monitorDisabled = true;
        monitorPressed = true;
        monitorTitle = paused
          ? 'Downtify is already monitoring this ' + pageInfo.kind + ' (paused in Downtify).'
          : 'Downtify is already monitoring this ' + pageInfo.kind + '.';
      } else if (apiMonitors.loading && !apiMonitors.loaded) {
        monitorDisabled = true;
        monitorTitle = 'Checking existing Downtify monitors…';
      } else if (monitorSubmitting) {
        monitorLabel = 'Starting monitor…';
        monitorDisabled = true;
        monitorTitle = 'Setting up the monitor in Downtify.';
      } else if (pageInfo.kind === 'artist') {
        monitorTitle = monitorOptionsOpen
          ? 'Close the artist monitor options.'
          : 'Set up a Downtify artist monitor. Choose new releases only or the release types to download.';
      } else {
        monitorTitle = 'Watch this playlist in Downtify. It downloads all songs now, then new songs when they are added.';
      }
    }
    panel.monitor.hidden = monitorMode !== 'ext' && monitorMode !== 'api';
    if (panel.monitor.textContent !== monitorLabel) panel.monitor.textContent = monitorLabel;
    if (panel.monitor.title !== monitorTitle) panel.monitor.title = monitorTitle;
    if (panel.monitor.className !== monitorClass) panel.monitor.className = monitorClass;
    panel.monitor.disabled = monitorDisabled;
    panel.monitor.setAttribute('aria-pressed', monitorPressed ? 'true' : 'false');
    panel.monitor.dataset.monitorMode = monitorMode;
    syncMonitorOptionsUi(pageInfo);
    if (monitorMode === 'ext' && extOn) scheduleExtMonitorAutoRun(pageInfo);
    panel.recheck.hidden = !config.signedIn;
    panel.recheck.disabled = busy;
    panel.signin.hidden = config.signedIn;

    let status = 'ok';
    if (!config.signedIn) status = 'off';
    else if (lastError || errors) status = 'error';
    else if (busy || checking || rechecking || active) status = 'busy';
    panel.wrap.dataset.status = status;
    panel.dot.dataset.status = status;
    syncOpenMenus();
  }

  function normalizeSong(raw) {
    if (!raw || typeof raw !== 'object') return null;
    let videoId = String(raw.videoId || '').trim();
    if (!videoId && raw.url) videoId = parser.videoIdFromHref(raw.url) || '';
    const key = String(raw.key || (videoId ? 'yt:' + videoId : '')).trim();
    const title = parser.clean(raw.title || raw.name || '').slice(0, 300);
    if (!key || !title) return null;
    if (raw.kind === 'episode' || raw.kind === 'podcast') return null;
    return {
      key: key,
      videoId: videoId,
      title: title,
      artist: parser.clean(raw.artist || '').slice(0, 200),
      album: parser.clean(raw.album || '').slice(0, 200),
      duration: Number(raw.duration) || 0,
      kind: raw.kind === 'video' ? 'video' : 'song',
      url: raw.url || (videoId ? 'https://music.youtube.com/watch?v=' + videoId : '')
    };
  }

  function applyCacheResponse(response) {
    cacheByKey.clear();
    if (!response || !response.ok) return;
    if (Number(response.ownedTtlMs) > 0) cacheOwnedTtlMs = Number(response.ownedTtlMs);
    const entries = response.entries && typeof response.entries === 'object' ? response.entries : {};
    for (const key of Object.keys(entries)) {
      const entry = entries[key];
      if (entry && typeof entry === 'object') cacheByKey.set(key, entry);
    }
  }

  function rememberCacheEntry(key, entry) {
    if (!key || !entry) return;
    cacheByKey.set(key, Object.assign({}, entry));
  }

  function isPendingJob(job) {
    return !!(job && (job.status === 'queued' || job.status === 'downloading'));
  }

  function isCacheJobUsable(job) {
    if (!isPendingJob(job)) return false;
    const since = Number(job.since) || 0;
    return !since || Date.now() - since <= PENDING_JOB_MAX_MS;
  }

  function isOwnedCacheFresh(entry) {
    if (!entry || entry.state !== 'owned') return false;
    const checkedAt = Number(entry.checkedAt) || 0;
    if (!checkedAt) return false;
    return Date.now() - checkedAt <= cacheOwnedTtlMs;
  }

  // Applies a saved result from the cache to a state.
  // Returns: 'cached' (fresh, no request), 'recheck' (show saved result with
  // pulsing border and ask the server), 'pending' (queued/downloading job to
  // watch in the queue), or 'none' (no useful saved result).
  function seedStateFromCache(state, cached) {
    if (!cached) return 'none';
    if (cached.state === 'owned') {
      Object.assign(state, {
        status: 'owned',
        file: cached.file || '',
        match: cached.match || '',
        libraryTitle: cached.libraryTitle || '',
        libraryArtist: cached.libraryArtist || '',
        error: '',
        jobId: '',
        progress: 0,
        missingPolls: 0,
        reconciling: false,
        cached: true
      });
      if (isOwnedCacheFresh(cached)) {
        state.rechecking = false;
        return 'cached';
      }
      state.rechecking = true;
      return 'recheck';
    }
    if (cached.state === 'missing') {
      Object.assign(state, {
        status: 'missing',
        file: '',
        match: '',
        libraryTitle: '',
        libraryArtist: '',
        error: '',
        jobId: '',
        progress: 0,
        missingPolls: 0,
        reconciling: false,
        cached: true
      });
      if (isCacheJobUsable(cached.job)) {
        state.status = cached.job.status === 'downloading' ? 'downloading' : 'queued';
        state.progress = Number(cached.job.progress) || 0;
        state.jobId = cached.job.jobId || '';
        state.rechecking = false;
        return 'pending';
      }
      state.rechecking = true;
      return 'recheck';
    }
    return 'none';
  }

  function schedulePendingSync() {
    if (!config.signedIn || pendingSyncTimer || queueSyncRunning) return;
    pendingSyncTimer = setTimeout(function () {
      pendingSyncTimer = null;
      syncPendingFromQueue();
    }, 300);
  }

  function handleSongs(rawSongs) {
    const incoming = Array.isArray(rawSongs) ? rawSongs : [];
    const current = new Map();
    for (const raw of incoming) {
      const song = normalizeSong(raw);
      if (song) current.set(song.key, song);
    }
    songsByKey.clear();
    for (const [key, song] of current) songsByKey.set(key, song);

    const inBulk = bulkIsBusy();
    const toRequest = [];
    let hasCachedPending = false;
    for (const [key, song] of current) {
      let state = states.get(key);
      if (!state) {
        state = {
          song: song,
          status: configLoaded ? (config.signedIn ? 'checking' : 'signedout') : 'checking'
        };
        states.set(key, state);
        if (configLoaded && config.signedIn) {
          const seed = seedStateFromCache(state, cacheByKey.get(key));
          if (!inBulk && (seed === 'recheck' || seed === 'none')) toRequest.push(song);
          else if (seed === 'pending') hasCachedPending = true;
        }
      } else {
        state.song = Object.assign(state.song || {}, song);
        if (configLoaded && config.signedIn && !inBulk) {
          if (state.status === 'signedout') {
            const seed = seedStateFromCache(state, cacheByKey.get(key));
            if (seed === 'recheck' || seed === 'none') toRequest.push(song);
            else if (seed === 'pending') hasCachedPending = true;
          } else if (state.status === 'checking' && !state.rechecking && !requested.has(key) && !lookupBuffer.has(key)) {
            toRequest.push(song);
          }
        }
      }
      if (!inBulk && state.rechecking && state.status === 'missing' && !lookupBuffer.has(key) && !requested.has(key)) {
        // A cached missing song seeded earlier is already listed for recheck.
        if (toRequest.indexOf(song) === -1 && !toRequest.some(function (item) { return item.key === key; })) {
          toRequest.push(song);
        }
      }
    }

    syncRows();
    if (!inBulk && toRequest.length) enqueueLookup(toRequest, matchEpoch);
    if (!inBulk && hasCachedPending) schedulePendingSync();
    updatePanel();
    ensureQueuePoll();
    const pageInfo = currentPageInfo();
    if (configLoaded && config.signedIn && pageInfo.kind !== 'none' && monitorState.pageKey !== pageInfo.key) {
      refreshMonitorState();
    }
  }

  function enqueueLookup(songs, epoch) {
    if (!config.signedIn) return;
    for (const song of songs) {
      if (!song || !song.key) continue;
      const state = states.get(song.key);
      if (!state) continue;
      if (state.status === 'working' || state.status === 'queued' || state.status === 'downloading') continue;
      if (requested.has(song.key) || lookupBuffer.has(song.key)) continue;
      state.error = '';
      if (state.status === 'owned' || state.status === 'missing') {
        state.rechecking = true;
      } else {
        state.status = 'checking';
        state.rechecking = false;
      }
      lookupBuffer.set(song.key, song);
      updateKeyButtons(song.key);
    }
    updatePanel();
    if (lookupTimer) return;
    lookupTimer = setTimeout(function () {
      lookupTimer = null;
      flushLookup(epoch);
    }, 120);
  }

  function flushLookup(epoch) {
    if (epoch !== matchEpoch) return;
    if (!config.signedIn) {
      lookupBuffer.clear();
      return;
    }
    const batch = [];
    while (lookupBuffer.size && batch.length < 200) {
      const first = lookupBuffer.entries().next().value;
      const key = first[0];
      const song = first[1];
      lookupBuffer.delete(key);
      if (!requested.has(key)) {
        requested.add(key);
        batch.push(song);
      }
    }
    if (lookupBuffer.size && !lookupTimer) {
      lookupTimer = setTimeout(function () {
        lookupTimer = null;
        flushLookup(epoch);
      }, 80);
    }
    if (!batch.length) return;
    sendMessage({ type: 'matchSongs', songs: batch, group: cacheGroupForPage() }).then(function (response) {
      if (epoch !== matchEpoch) return;
      for (const song of batch) requested.delete(song.key);
      handleMatchResponse(batch, response);
    });
  }

  function clearLookupQueue() {
    if (lookupTimer) {
      clearTimeout(lookupTimer);
      lookupTimer = null;
    }
    lookupBuffer.clear();
    requested.clear();
  }

  function handleMatchResponse(batch, response) {
    if (!response || !response.ok) {
      const code = response && response.code ? response.code : '';
      if (code === 'unauthorized' || code === 'not_signed_in') {
        handleSignedOut(response && response.error ? response.error : 'Sign in to Downtify again.');
        return;
      }
      const message = response && response.error ? response.error : 'Could not check your Downtify library.';
      lastError = message;
      for (const song of batch) {
        const state = states.get(song.key);
        if (!state) continue;
        if (state.status === 'checking') {
          state.status = 'checkerror';
          state.rechecking = false;
          state.error = message;
        } else if (state.rechecking) {
          state.rechecking = false;
        }
      }
      updateAllButtons();
      updatePanel();
      return;
    }

    lastError = '';
    const results = response.results && typeof response.results === 'object' ? response.results : {};
    const now = Date.now();
    for (const song of batch) {
      const state = states.get(song.key);
      if (!state) continue;
      const result = results[song.key];
      if (result && result.state === 'owned') {
        state.status = 'owned';
        state.rechecking = false;
        state.cached = false;
        state.file = result.file || '';
        state.match = result.match || '';
        state.libraryTitle = result.libraryTitle || '';
        state.libraryArtist = result.libraryArtist || '';
        state.error = '';
        state.jobId = '';
        state.progress = 0;
        state.missingPolls = 0;
        state.reconciling = false;
        const checkedAt = Number(result.checkedAt) || now;
        rememberCacheEntry(song.key, {
          state: 'owned',
          file: state.file,
          match: state.match,
          libraryTitle: state.libraryTitle,
          libraryArtist: state.libraryArtist,
          checkedAt: checkedAt,
          updatedAt: checkedAt,
          job: null
        });
      } else {
        const previous = cacheByKey.get(song.key) || null;
        const activeDownload = state.status === 'working' || state.status === 'queued' || state.status === 'downloading' || state.status === 'error' || state.status === 'signedout';
        if (activeDownload) {
          state.rechecking = false;
        } else {
          state.status = 'missing';
          state.rechecking = false;
          state.cached = false;
          state.error = '';
          state.file = '';
          state.match = '';
          state.libraryTitle = '';
          state.libraryArtist = '';
          state.jobId = '';
          state.progress = 0;
          state.missingPolls = 0;
          state.reconciling = false;
        }
        const checkedAt = Number(result && result.checkedAt) || now;
        let keepJob = previous && previous.state === 'missing' && isPendingJob(previous.job) ? previous.job : null;
        if (state.status === 'error' || state.status === 'signedout') keepJob = null;
        if ((state.status === 'queued' || state.status === 'downloading') && !keepJob) {
          keepJob = {
            status: state.status,
            jobId: state.jobId || '',
            progress: Number(state.progress) || 0,
            since: now
          };
        }
        rememberCacheEntry(song.key, {
          state: 'missing',
          file: '',
          match: '',
          libraryTitle: '',
          libraryArtist: '',
          checkedAt: checkedAt,
          updatedAt: checkedAt,
          job: keepJob
        });
      }
      updateKeyButtons(song.key);
    }
    updatePanel();
    if (config.signedIn && hasPendingDownloads()) syncPendingFromQueue();
  }

  function handleSignedOut(error) {
    config.signedIn = false;
    if (error) lastError = error;
    monitorCheckToken++;
    apiMonitorsSeq++;
    apiMonitors = { scope: '', loaded: false, loading: false, watches: [] };
    monitorSubmitSeq++;
    monitorSubmitting = false;
    monitorOptionsOpen = false;
    monitorOptionsError = '';
    clearMonitorAutoTimer();
    matchEpoch++;
    clearLookupQueue();
    if (queueTimer) {
      clearTimeout(queueTimer);
      queueTimer = null;
    }
    if (pendingSyncTimer) {
      clearTimeout(pendingSyncTimer);
      pendingSyncTimer = null;
    }
    for (const state of states.values()) {
      state.status = 'signedout';
      state.rechecking = false;
      state.error = '';
      state.jobId = '';
      state.missingPolls = 0;
      state.reconciling = false;
      state.progress = 0;
    }
    syncRows();
    updatePanel();
  }

  function onBadgeClick(key) {
    const state = states.get(key);
    if (!state) return;
    if (state.status === 'signedout') {
      openOptions();
      return;
    }
    if (state.status === 'missing' || state.status === 'error') {
      startDownload(key);
      return;
    }
    if (state.status === 'checkerror') {
      state.status = 'checking';
      state.error = '';
      updateKeyButtons(key);
      enqueueLookup([state.song], matchEpoch);
    }
  }

  function startDownload(key) {
    const state = states.get(key);
    if (!state || state.status === 'working') return;
    state.status = 'working';
    state.rechecking = false;
    state.cached = false;
    state.error = '';
    state.missingPolls = 0;
    state.reconciling = false;
    updateKeyButtons(key);
    updatePanel();
    sendMessage({ type: 'downloadSong', song: state.song }).then(function (response) {
      const current = states.get(key);
      if (!current) return;
      const now = Date.now();
      if (response && response.ok && response.state === 'owned') {
        current.status = 'owned';
        current.rechecking = false;
        current.cached = false;
        current.file = response.file || '';
        current.match = 'already_in_library';
        current.jobId = '';
        current.progress = 0;
        current.error = '';
        rememberCacheEntry(key, {
          state: 'owned',
          file: current.file,
          match: current.match,
          libraryTitle: '',
          libraryArtist: '',
          checkedAt: now,
          updatedAt: now,
          job: null
        });
      } else if (response && response.ok && response.state === 'queued') {
        const jobId = response.jobId || '';
        const previous = cacheByKey.get(key) || null;
        current.status = 'queued';
        current.rechecking = false;
        current.cached = false;
        current.jobId = jobId;
        current.missingPolls = 0;
        current.reconciling = false;
        current.error = '';
        rememberCacheEntry(key, {
          state: 'missing',
          file: '',
          match: '',
          libraryTitle: '',
          libraryArtist: '',
          checkedAt: (previous && previous.checkedAt) || now,
          updatedAt: now,
          job: { status: 'queued', jobId: jobId, progress: 0, since: now }
        });
      } else if (response && (response.code === 'unauthorized' || response.code === 'not_signed_in')) {
        handleSignedOut(response.error || 'Sign in to Downtify again.');
        return;
      } else {
        current.status = 'error';
        current.rechecking = false;
        current.jobId = '';
        current.error = response && response.error ? response.error : 'Could not start the download.';
        const previous = cacheByKey.get(key);
        if (previous && previous.job) rememberCacheEntry(key, Object.assign({}, previous, { job: null, updatedAt: now }));
      }
      updateKeyButtons(key);
      updatePanel();
      ensureQueuePoll();
    });
  }

  function hasPendingDownloads() {
    for (const state of states.values()) {
      if (state.status === 'queued' || state.status === 'downloading') return true;
    }
    return false;
  }

  function ensureQueuePoll() {
    if (queueTimer) return;
    if (!hasPendingDownloads()) return;
    queueTimer = setTimeout(function () {
      queueTimer = null;
      pollQueue();
    }, 4000);
  }

  function syncPendingFromQueue() {
    if (!config.signedIn || queueSyncRunning) return;
    queueSyncRunning = true;
    sendMessage({ type: 'getQueueSnapshot' }).then(function (response) {
      queueSyncRunning = false;
      if (!config.signedIn || !response) return;
      if (!response.ok) {
        if (response.code === 'unauthorized') handleSignedOut(response.error || 'Sign in to Downtify again.');
        else ensureQueuePoll();
        return;
      }
      const items = Array.isArray(response.items) ? response.items : [];
      const now = Date.now();
      let changed = false;
      for (const item of items) {
        if (!item || !item.videoId) continue;
        const key = 'yt:' + item.videoId;
        const state = states.get(key);
        if (!state || !songsByKey.has(key)) continue;
        if (state.status !== 'checking' && state.status !== 'missing' &&
          state.status !== 'queued' && state.status !== 'downloading') continue;
        const previous = cacheByKey.get(key) || null;
        if (item.status === 'queued' || item.status === 'downloading') {
          state.status = item.status;
          state.rechecking = false;
          state.cached = false;
          state.progress = Number(item.progress) || 0;
          if (item.songId) state.jobId = item.songId;
          state.missingPolls = 0;
          state.reconciling = false;
          state.error = '';
          rememberCacheEntry(key, {
            state: 'missing',
            file: '',
            match: '',
            libraryTitle: '',
            libraryArtist: '',
            checkedAt: (previous && previous.checkedAt) || now,
            updatedAt: now,
            job: {
              status: item.status,
              jobId: item.songId || state.jobId || (previous && previous.job && previous.job.jobId) || '',
              progress: Number(item.progress) || 0,
              since: (previous && previous.job && previous.job.since) || now
            }
          });
          changed = true;
        } else if (item.status === 'done') {
          state.status = 'owned';
          state.rechecking = false;
          state.cached = false;
          state.file = item.filename || state.file || '';
          state.jobId = '';
          state.error = '';
          state.missingPolls = 0;
          state.reconciling = false;
          rememberCacheEntry(key, {
            state: 'owned',
            file: state.file,
            match: (previous && previous.match) || 'queue_done',
            libraryTitle: (previous && previous.libraryTitle) || '',
            libraryArtist: (previous && previous.libraryArtist) || '',
            checkedAt: now,
            updatedAt: now,
            job: null
          });
          changed = true;
        }
      }
      if (changed) {
        updateAllButtons();
        updatePanel();
      }
      ensureQueuePoll();
    });
  }

  function reconcilePending(key) {
    const state = states.get(key);
    if (!state || !state.song) return;
    sendMessage({ type: 'matchSongs', songs: [state.song], group: cacheGroupForPage() }).then(function (response) {
      const cur = states.get(key);
      if (!cur) return;
      cur.reconciling = false;
      if (cur.status !== 'queued' && cur.status !== 'downloading') return;
      if (response && !response.ok && (response.code === 'unauthorized' || response.code === 'not_signed_in')) {
        handleSignedOut(response.error || 'Sign in to Downtify again.');
        return;
      }
      const result = response && response.ok && response.results ? response.results[key] : null;
      if (result && result.state === 'owned') {
        const now = Date.now();
        cur.status = 'owned';
        cur.rechecking = false;
        cur.cached = false;
        cur.file = result.file || '';
        cur.match = result.match || '';
        cur.jobId = '';
        cur.error = '';
        cur.missingPolls = 0;
        rememberCacheEntry(key, {
          state: 'owned',
          file: cur.file,
          match: cur.match,
          libraryTitle: result.libraryTitle || '',
          libraryArtist: result.libraryArtist || '',
          checkedAt: Number(result.checkedAt) || now,
          updatedAt: now,
          job: null
        });
        updateKeyButtons(key);
        updatePanel();
        return;
      }
      if (cur.missingPolls >= 8) {
        const previous = cacheByKey.get(key);
        cur.status = 'error';
        cur.rechecking = false;
        cur.error = 'Download job was not found in the Downtify queue.';
        cur.jobId = '';
        cur.missingPolls = 0;
        if (previous && previous.job) rememberCacheEntry(key, Object.assign({}, previous, { job: null, updatedAt: Date.now() }));
        updateKeyButtons(key);
        updatePanel();
      }
    });
  }

  function pollQueue() {
    const pending = [];
    for (const [key, state] of states) {
      if (state.status === 'queued' || state.status === 'downloading') pending.push([key, state]);
    }
    if (!pending.length) return;
    const items = pending.map(function (entry) {
      return {
        key: entry[0],
        jobId: entry[1].jobId || '',
        videoId: entry[1].song && entry[1].song.videoId ? entry[1].song.videoId : '',
        finalMiss: (entry[1].missingPolls || 0) >= 7
      };
    });
    sendMessage({ type: 'checkQueue', items: items }).then(function (response) {
      if (!response || !response.ok) {
        if (response && (response.code === 'unauthorized' || response.code === 'not_signed_in')) {
          handleSignedOut(response.error || 'Sign in to Downtify again.');
          return;
        }
        lastError = response && response.error ? response.error : 'Could not read the Downtify queue.';
        updatePanel();
        ensureQueuePoll();
        return;
      }
      lastError = '';
      const statuses = response.statuses && typeof response.statuses === 'object' ? response.statuses : {};
      for (const entry of pending) {
        const key = entry[0];
        const state = states.get(key);
        if (!state) continue;
        const job = statuses[key];
        if (!job) {
          state.missingPolls = (state.missingPolls || 0) + 1;
          if (!state.reconciling && (state.missingPolls === 2 || state.missingPolls === 8)) {
            state.reconciling = true;
            reconcilePending(key);
          } else if (!state.reconciling && state.missingPolls > 8) {
            const previous = cacheByKey.get(key);
            state.status = 'error';
            state.error = 'Download job was not found in the Downtify queue.';
            state.jobId = '';
            state.missingPolls = 0;
            if (previous && previous.job) rememberCacheEntry(key, Object.assign({}, previous, { job: null, updatedAt: Date.now() }));
          }
          continue;
        }
        state.missingPolls = 0;
        state.reconciling = false;
        state.rechecking = false;
        const now = Date.now();
        const previous = cacheByKey.get(key) || null;
        if (job.status === 'done') {
          state.status = 'owned';
          state.cached = false;
          state.file = job.filename || state.file || '';
          state.jobId = '';
          state.error = '';
          rememberCacheEntry(key, {
            state: 'owned',
            file: state.file,
            match: (previous && previous.match) || 'queue_done',
            libraryTitle: (previous && previous.libraryTitle) || '',
            libraryArtist: (previous && previous.libraryArtist) || '',
            checkedAt: now,
            updatedAt: now,
            job: null
          });
        } else if (job.status === 'error') {
          state.status = 'error';
          state.jobId = '';
          state.error = job.message || 'Downtify could not download this song.';
          if (previous && previous.job) rememberCacheEntry(key, Object.assign({}, previous, { job: null, updatedAt: now }));
        } else if (job.status === 'downloading') {
          state.status = 'downloading';
          state.progress = Number(job.progress) || 0;
          rememberCacheEntry(key, {
            state: 'missing',
            file: '',
            match: '',
            libraryTitle: '',
            libraryArtist: '',
            checkedAt: (previous && previous.checkedAt) || now,
            updatedAt: now,
            job: {
              status: 'downloading',
              jobId: (previous && previous.job && previous.job.jobId) || state.jobId || '',
              progress: state.progress,
              since: (previous && previous.job && previous.job.since) || now
            }
          });
        } else {
          state.status = 'queued';
          rememberCacheEntry(key, {
            state: 'missing',
            file: '',
            match: '',
            libraryTitle: '',
            libraryArtist: '',
            checkedAt: (previous && previous.checkedAt) || now,
            updatedAt: now,
            job: {
              status: 'queued',
              jobId: (previous && previous.job && previous.job.jobId) || state.jobId || '',
              progress: 0,
              since: (previous && previous.job && previous.job.since) || now
            }
          });
        }
      }
      updateAllButtons();
      updatePanel();
      ensureQueuePoll();
    });
  }

  async function refreshAll(force) {
    const wantsForce = force === true;
    const previousScope = (config.serverUrl || '') + '|' + (config.username || '');
    const responses = await Promise.all([
      sendMessage({ type: 'getConfig' }),
      sendMessage({ type: 'getCache' })
    ]);
    const response = responses[0];
    const cacheResponse = responses[1];
    if (response && response.ok) {
      config = {
        signedIn: !!response.signedIn,
        serverUrl: response.serverUrl || '',
        username: response.username || '',
        role: response.role || '',
        serverName: response.serverName || ''
      };
      configLoaded = true;
      lastError = '';
    } else {
      configLoaded = true;
      lastError = response && response.error ? response.error : 'Could not load extension settings.';
    }
    const nextScope = (config.serverUrl || '') + '|' + (config.username || '');
    if (previousScope !== nextScope || !config.signedIn) {
      if (bulkIsBusy()) {
        bulk = null;
        setBridgePaused(false);
      }
      setBulkNote('', false);
      clearMonitorAutoTimer();
      monitorState = { pageKey: '', storageKey: '', enabled: false };
      monitorAutoRan = '';
      monitorCheckToken++;
      apiMonitorsSeq++;
      apiMonitors = { scope: '', loaded: false, loading: false, watches: [] };
      monitorSubmitSeq++;
      monitorSubmitting = false;
      monitorOptionsOpen = false;
      monitorOptionsError = '';
    }
    if (config.signedIn) applyCacheResponse(cacheResponse);
    else cacheByKey.clear();

    matchEpoch++;
    clearLookupQueue();
    if (pendingSyncTimer) {
      clearTimeout(pendingSyncTimer);
      pendingSyncTimer = null;
    }
    if (!config.signedIn && queueTimer) {
      clearTimeout(queueTimer);
      queueTimer = null;
    }

    const toRequest = [];
    let needsPendingSync = false;
    for (const [key, state] of states) {
      if (!songsByKey.has(key)) continue;
      if (!config.signedIn) {
        state.status = 'signedout';
        state.rechecking = false;
        state.error = '';
        state.jobId = '';
        state.missingPolls = 0;
        state.reconciling = false;
        state.progress = 0;
        continue;
      }
      const song = state.song || songsByKey.get(key);
      if (state.status === 'working' || state.status === 'queued' || state.status === 'downloading') {
        state.rechecking = false;
        continue;
      }
      if (wantsForce) {
        if (state.status === 'owned' || state.status === 'missing') {
          state.rechecking = true;
        } else {
          state.status = 'checking';
          state.rechecking = false;
        }
        state.error = '';
        toRequest.push(song);
        continue;
      }
      if (state.status === 'signedout' || state.status === 'checking' || state.status === 'checkerror' || state.status === 'error') {
        const seed = seedStateFromCache(state, cacheByKey.get(key));
        if (seed === 'recheck' || seed === 'none') toRequest.push(song);
        else if (seed === 'pending') needsPendingSync = true;
      } else if (state.status === 'owned' || state.status === 'missing') {
        if (state.rechecking) toRequest.push(song);
      }
    }
    syncRows();
    updateAllButtons();
    updatePanel();
    if (toRequest.length) enqueueLookup(toRequest, matchEpoch);
    if (needsPendingSync) schedulePendingSync();
    ensureQueuePoll();
    requestScan();
    refreshMonitorState();
  }

  function scheduleRefresh() {
    if (refreshTimer) clearTimeout(refreshTimer);
    refreshTimer = setTimeout(function () {
      refreshTimer = null;
      refreshAll();
    }, 120);
  }

  function onPageMessage(event) {
    if (event.source !== window || event.origin !== location.origin) return;
    const message = event.data;
    if (!message || message.channel !== PAGE_CHANNEL || message.type !== 'songs' || message.nonce !== nonce) return;
    if (typeof message.url === 'string' && message.url !== location.href) return;
    if (pageScanPaused()) return;
    bridgeResponded = true;
    if (fallbackTimer) {
      clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
    try {
      handleSongs(message.songs);
    } catch (err) {}
  }

  function setBridgePaused(active) {
    try {
      window.postMessage({ channel: CONTENT_CHANNEL, type: 'loading', nonce: nonce, active: !!active }, location.origin);
    } catch (err) {}
  }

  function requestScan() {
    bridgeResponded = false;
    if (fallbackTimer) clearTimeout(fallbackTimer);
    try {
      window.postMessage({ channel: CONTENT_CHANNEL, type: 'scan', nonce: nonce }, location.origin);
    } catch (err) {}
    fallbackTimer = setTimeout(function () {
      fallbackTimer = null;
      if (bridgeResponded) return;
      try {
        handleSongs(parser.parseRows(document));
      } catch (err) {}
    }, 1200);
  }

  function scheduleScan(delay) {
    if (scanTimer) clearTimeout(scanTimer);
    scanTimer = setTimeout(function () {
      scanTimer = null;
      updatePanelPosition();
      updatePanel();
      syncOpenMenus();
      syncSelectBar();
    }, typeof delay === 'number' ? delay : 260);
  }

  function resetPageState() {
    bulk = null;
    panelStatsToken++;
    panelStats = { visibleCount: 0, owned: 0, missing: 0, checking: 0, rechecking: 0, active: 0, errors: 0 };
    clearMonitorAutoTimer();
    setBridgePaused(false);
    setBulkNote('', false);
    monitorState = { pageKey: '', storageKey: '', enabled: false };
    monitorAutoRan = '';
    monitorCheckToken++;
    apiMonitorsSeq++;
    apiMonitors = { scope: '', loaded: false, loading: false, watches: [] };
    monitorSubmitSeq++;
    monitorSubmitting = false;
    monitorOptionsOpen = false;
    monitorOptionsError = '';
  }

  function handleLocationChange() {
    if (location.href === lastHref) return;
    lastHref = location.href;
    resetPageState();
    scheduleScan(350);
    requestScan();
    refreshMonitorState();
    scheduleLikedSync(2500);
  }

  function setupObservers() {
    window.addEventListener('message', onPageMessage);
    window.addEventListener('yt-navigate-finish', function () {
      if (location.href !== lastHref) {
        handleLocationChange();
        return;
      }
      scheduleScan(350);
    });
    window.addEventListener('resize', updatePanelPosition);
    setInterval(function () {
      if (location.href === lastHref) return;
      handleLocationChange();
    }, 900);

    if (!document.body) return;
    try {
      observer = new MutationObserver(function (records) {
        if (pageScanPaused()) return;
        let relevant = false;
        for (const record of records) {
          const target = record.target && record.target.nodeType === 1 ? record.target : null;
          if (target && target.closest && target.closest('.dtym-thumb-btn, #dtym-panel-host, [data-dtym-menu-key], .dtym-hover-btn, .dtym-select-btn')) continue;
          if (record.addedNodes && record.addedNodes.length) {
            for (const node of record.addedNodes) {
              if (node.nodeType === 1 && (node.id === 'dtym-panel-host' || (node.classList && (node.classList.contains('dtym-thumb-btn') || node.classList.contains('dtym-hover-btn') || node.classList.contains('dtym-select-btn'))))) continue;
              relevant = true;
              break;
            }
            if (relevant) break;
          } else if (record.removedNodes && record.removedNodes.length) {
            relevant = true;
            break;
          } else if (record.type === 'characterData') {
            relevant = true;
            break;
          }
        }
        if (relevant) scheduleScan();
      });
      observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    } catch (err) {}
  }

  chrome.storage.onChanged.addListener(function (changes, area) {
    if (area !== 'local') return;
    if (changes.token || changes.serverUrl || changes.username || changes.role || changes.serverName) {
      scheduleRefresh();
    }
    if (changes.likedSyncEnabled) {
      if (changes.likedSyncEnabled.newValue) {
        likedSyncSortCheckedAt = 0;
        scheduleLikedSync(500);
      } else {
        if (likedSyncTimer) {
          clearTimeout(likedSyncTimer);
          likedSyncTimer = null;
        }
        setLikedSyncBlocked('');
      }
    }
  });

  chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
    if (!message || typeof message !== 'object') return false;
    if (message.type === 'refreshPage') {
      refreshAll(true).then(function () { sendResponse({ ok: true }); }).catch(function () { sendResponse({ ok: true }); });
      return true;
    }
    if (message.type === 'getSortState') {
      getSortState().then(function (state) {
        sendResponse(state);
      }).catch(function (err) {
        sendResponse({ ok: false, found: false, label: '', options: [], error: err && err.message ? err.message : 'Could not read the Sort menu.' });
      });
      return true;
    }
    if (message.type === 'setSort') {
      setSortOptionByLabel(message.label).then(function (result) {
        sendResponse(result);
      }).catch(function (err) {
        sendResponse({ ok: false, changed: false, error: err && err.message ? err.message : 'Could not set the Sort menu.' });
      });
      return true;
    }
    if (message.type === 'startLikedCatalog') {
      resumeLikedCatalog();
      sendResponse({ ok: true });
      return false;
    }
    return false;
  });

  async function init() {
    buildPanel();
    updatePanelPosition();
    setupObservers();
    // Add the MAIN-world bridge on page load. It reads row.data, which this
    // isolated script cannot see, and posts plain JSON song rows back here.
    const bridgeRequest = sendMessage({ type: 'injectBridge' });
    const responses = await Promise.all([
      sendMessage({ type: 'getConfig' }),
      sendMessage({ type: 'getCache' })
    ]);
    const response = responses[0];
    const cacheResponse = responses[1];
    configLoaded = true;
    if (response && response.ok) {
      config = {
        signedIn: !!response.signedIn,
        serverUrl: response.serverUrl || '',
        username: response.username || '',
        role: response.role || '',
        serverName: response.serverName || ''
      };
    } else {
      lastError = response && response.error ? response.error : 'Could not load extension settings.';
    }
    if (config.signedIn) applyCacheResponse(cacheResponse);
    else cacheByKey.clear();
    updatePanel();
    refreshMonitorState();
    await bridgeRequest;
    requestScan();
    resumeLikedCatalog();
    scheduleLikedSync(2000);
  }

  init();
})();
