/*
 * YouTube Music song parser.
 *
 * Handles the layouts that show one song:
 *  - list rows (playlists, albums, search results, library songs)
 *  - song cards (search top result, home shelves)
 *  - queue items (Now Playing page and Up Next panel)
 *
 * Runs in two places:
 *  - the page (MAIN) world, through page-bridge.js, where element.data is visible
 *  - the extension content script, as a fallback that reads the same items from DOM
 */
(function (root, factory) {
  const parser = factory();
  if (typeof module === 'object' && module.exports) module.exports = parser;
  else root.DTYMParser = parser;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const LIST_ROW_SELECTOR = 'ytmusic-responsive-list-item-renderer, ytmusic-music-responsive-list-item-renderer';
  const CARD_SELECTOR = 'ytmusic-two-row-item-renderer, ytmusic-card-shelf-renderer';
  const QUEUE_SELECTOR = 'ytmusic-player-queue-item';
  const ROW_SELECTOR = LIST_ROW_SELECTOR + ', ' + CARD_SELECTOR + ', ' + QUEUE_SELECTOR;
  const WATCH_RE = /[?&]v=([A-Za-z0-9_-]{11})/;
  const TIME_RE = /^\d{1,2}:\d{2}(?::\d{2})?$/;
  const YEAR_RE = /^(19|20)\d{2}$/;
  const TYPE_PREFIX = /^(Song|Video|Episode|Podcast|Single|Album|Playlist|Artist|Profile)\s*[•·]\s*/i;
  const NON_SONG_TYPES = new Set(['episode', 'podcast', 'single', 'album', 'playlist', 'artist', 'profile']);
  const PODCAST_VIDEO_TYPE = 'MUSIC_VIDEO_TYPE_PODCAST_EPISODE';

  function clean(value) {
    return String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  }

  function foldText(text) {
    let value = String(text == null ? '' : text);
    if (value.normalize) value = value.normalize('NFD');
    return value.replace(/[\u0300-\u036f]/g, '').toLowerCase();
  }

  function parseDuration(text) {
    const value = clean(text);
    if (!TIME_RE.test(value)) return 0;
    const parts = value.split(':').map(Number);
    if (parts.some(function (part) { return !Number.isFinite(part); })) return 0;
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    return 0;
  }

  function textFromRuns(obj) {
    if (!obj) return '';
    if (Array.isArray(obj.runs)) {
      return obj.runs.map(function (run) { return (run && run.text) || ''; }).join('');
    }
    if (typeof obj.simpleText === 'string') return obj.simpleText;
    if (typeof obj.content === 'string') return obj.content;
    return '';
  }

  function splitParts(value) {
    return clean(value)
      .split(/\s*[•·]\s*/)
      .map(function (part) { return clean(part); })
      .filter(Boolean);
  }

  function videoIdFromHref(href) {
    const match = String(href || '').match(WATCH_RE);
    return match ? match[1] : '';
  }

  function cleanArtist(value) {
    return clean(value).replace(/\s+-\s+Topic$/i, '').trim();
  }

  function makeSong(videoId, title, artist, album, duration, kind, source) {
    return {
      key: 'yt:' + videoId,
      videoId: videoId,
      title: title,
      artist: artist,
      album: album || '',
      duration: duration || 0,
      kind: kind === 'video' ? 'video' : 'song',
      url: 'https://music.youtube.com/watch?v=' + videoId,
      source: source || 'data'
    };
  }

  function videoIdFromEndpoint(endpoint) {
    return endpoint && endpoint.watchEndpoint && typeof endpoint.watchEndpoint.videoId === 'string'
      ? endpoint.watchEndpoint.videoId
      : '';
  }

  function playEndpointFromOverlay(overlay) {
    return overlay && overlay.musicItemThumbnailOverlayRenderer &&
      overlay.musicItemThumbnailOverlayRenderer.content &&
      overlay.musicItemThumbnailOverlayRenderer.content.musicPlayButtonRenderer &&
      overlay.musicItemThumbnailOverlayRenderer.content.musicPlayButtonRenderer.playNavigationEndpoint;
  }

  function videoTypeFromEndpoint(endpoint) {
    return (endpoint && endpoint.watchEndpoint &&
      endpoint.watchEndpoint.watchEndpointMusicSupportedConfigs &&
      endpoint.watchEndpoint.watchEndpointMusicSupportedConfigs.watchEndpointMusicConfig &&
      endpoint.watchEndpoint.watchEndpointMusicSupportedConfigs.watchEndpointMusicConfig.musicVideoType) || '';
  }

  function videoIdFromData(data) {
    if (data.playlistItemData && typeof data.playlistItemData.videoId === 'string') {
      return data.playlistItemData.videoId;
    }
    const columns = Array.isArray(data.flexColumns) ? data.flexColumns : [];
    for (const column of columns) {
      const runs = column && column.musicResponsiveListItemFlexColumnRenderer &&
        column.musicResponsiveListItemFlexColumnRenderer.text &&
        column.musicResponsiveListItemFlexColumnRenderer.text.runs;
      if (!Array.isArray(runs)) continue;
      for (const run of runs) {
        const endpoint = run && run.navigationEndpoint && run.navigationEndpoint.watchEndpoint;
        if (endpoint && typeof endpoint.videoId === 'string' && endpoint.videoId) return endpoint.videoId;
      }
    }
    const fromOverlay = videoIdFromEndpoint(playEndpointFromOverlay(data.overlay));
    return typeof fromOverlay === 'string' ? fromOverlay : '';
  }

  function videoTypeFromData(data) {
    for (const overlay of [data.overlay, data.thumbnailOverlay]) {
      const type = videoTypeFromEndpoint(playEndpointFromOverlay(overlay));
      if (type) return type;
    }
    return '';
  }

  function videoIdFromCardData(data) {
    if (!data || typeof data !== 'object') return '';
    let id = videoIdFromEndpoint(data.navigationEndpoint);
    if (id) return id;
    const runs = data.title && Array.isArray(data.title.runs) ? data.title.runs : [];
    for (const run of runs) {
      id = videoIdFromEndpoint(run && run.navigationEndpoint);
      if (id) return id;
    }
    const buttons = Array.isArray(data.buttons) ? data.buttons : [];
    for (const button of buttons) {
      const renderer = button && (button.buttonRenderer || button);
      id = videoIdFromEndpoint(renderer && renderer.command);
      if (id) return id;
    }
    for (const overlay of [data.thumbnailOverlay, data.overlay]) {
      id = videoIdFromEndpoint(playEndpointFromOverlay(overlay));
      if (id) return id;
    }
    return '';
  }

  function videoTypeFromCardData(data) {
    if (!data || typeof data !== 'object') return '';
    const fromNav = videoTypeFromEndpoint(data.navigationEndpoint);
    if (fromNav) return fromNav;
    const runs = data.title && Array.isArray(data.title.runs) ? data.title.runs : [];
    for (const run of runs) {
      const type = videoTypeFromEndpoint(run && run.navigationEndpoint);
      if (type) return type;
    }
    const buttons = Array.isArray(data.buttons) ? data.buttons : [];
    for (const button of buttons) {
      const renderer = button && (button.buttonRenderer || button);
      const type = videoTypeFromEndpoint(renderer && renderer.command);
      if (type) return type;
    }
    return videoTypeFromData(data);
  }

  function parseDataRenderer(data) {
    if (!data || typeof data !== 'object') return null;
    const columns = Array.isArray(data.flexColumns) ? data.flexColumns : [];
    const flex = columns
      .map(function (column) {
        return clean(textFromRuns(column && column.musicResponsiveListItemFlexColumnRenderer &&
          column.musicResponsiveListItemFlexColumnRenderer.text));
      })
      .filter(Boolean);
    const title = flex[0] || '';
    if (!title) return null;

    const videoId = videoIdFromData(data);
    if (!videoId) return null;
    if (videoTypeFromData(data) === PODCAST_VIDEO_TYPE) return null;

    const fixed = (Array.isArray(data.fixedColumns) ? data.fixedColumns : [])
      .map(function (column) {
        return clean(textFromRuns(column && column.musicResponsiveListItemFixedColumnRenderer &&
          column.musicResponsiveListItemFixedColumnRenderer.text));
      })
      .filter(Boolean);

    const second = flex[1] || '';
    const typeMatch = second.match(TYPE_PREFIX);
    let kind = 'song';
    let artist = '';
    let album = '';

    if (typeMatch) {
      const label = typeMatch[1].toLowerCase();
      if (NON_SONG_TYPES.has(label)) return null;
      kind = label === 'video' ? 'video' : 'song';
      const rest = second.slice(typeMatch[0].length).trim();
      artist = cleanArtist(rest.split(/\s*[•·]\s*/)[0] || '');
    } else {
      if (!second) return null;
      artist = cleanArtist(second);
      album = flex[2] || '';
    }
    if (!artist) return null;

    let duration = 0;
    for (const value of fixed) {
      duration = parseDuration(value);
      if (duration) break;
    }
    if (!duration) duration = parseDuration(textFromRuns(data.lengthText));

    return makeSong(videoId, title, artist, album, duration, kind, 'data');
  }

  function parseCardFields(title, second, videoId, videoType, source) {
    if (!title || !videoId) return null;
    if (videoType === PODCAST_VIDEO_TYPE) return null;
    const typeMatch = second.match(TYPE_PREFIX);
    if (!typeMatch) return null;
    const label = typeMatch[1].toLowerCase();
    if (NON_SONG_TYPES.has(label)) return null;
    const kind = label === 'video' ? 'video' : 'song';
    const rest = splitParts(second.slice(typeMatch[0].length));
    const artist = cleanArtist(rest[0] || '');
    if (!artist) return null;

    let album = '';
    let duration = 0;
    for (const part of rest.slice(1)) {
      const time = parseDuration(part);
      if (time) {
        if (!duration) duration = time;
      } else if (!album && !YEAR_RE.test(part)) {
        album = part;
      }
    }

    return makeSong(videoId, title, artist, album, duration, kind, source || 'data');
  }

  function parseCardData(data, source) {
    if (!data || typeof data !== 'object') return null;
    const title = clean(textFromRuns(data.title));
    const videoId = videoIdFromCardData(data);
    const second = clean(textFromRuns(data.subtitle));
    return parseCardFields(title, second, videoId, videoTypeFromCardData(data), source || 'data');
  }

  function parseQueueData(data) {
    if (!data || typeof data !== 'object') return null;
    const title = clean(textFromRuns(data.title));
    if (!title) return null;
    let videoId = typeof data.videoId === 'string' && data.videoId ? data.videoId : '';
    if (!videoId) videoId = videoIdFromCardData(data);
    if (!videoId) return null;
    if (videoTypeFromCardData(data) === PODCAST_VIDEO_TYPE) return null;

    const longParts = splitParts(textFromRuns(data.longBylineText));
    const shortParts = splitParts(textFromRuns(data.shortBylineText));
    const byline = longParts.length ? longParts : shortParts;
    const artist = cleanArtist(shortParts[0] || byline[0] || '');
    if (!artist) return null;
    if (/^(episode|podcast)$/i.test(artist)) return null;

    let album = '';
    if (byline.length >= 2) {
      const second = byline[1];
      if (second && !parseDuration(second) && !YEAR_RE.test(second)) album = second;
    }

    const duration = parseDuration(textFromRuns(data.lengthText));
    return makeSong(videoId, title, artist, album, duration, 'song', 'data');
  }

  function parseDomRow(row) {
    if (!row || !row.querySelector) return null;
    const titleEl = row.querySelector('.title') ||
      row.querySelector('#video-title') ||
      row.querySelector('a#video-title-link') ||
      row.querySelector('[slot="title"]');
    if (!titleEl) return null;

    const title = clean(titleEl.getAttribute('title') || titleEl.textContent);
    if (!title) return null;

    let link = titleEl.closest ? titleEl.closest('a[href]') : null;
    if (!link || !videoIdFromHref(link.getAttribute('href'))) {
      link = titleEl.querySelector('a[href*="watch?v="]') || row.querySelector('a[href*="watch?v="]');
    }
    const videoId = link ? videoIdFromHref(link.getAttribute('href')) : '';
    if (!videoId) return null;

    let cols = [];
    const columnEls = row.querySelectorAll('.secondary-flex-columns .flex-column');
    for (const el of columnEls) {
      const text = clean(el.getAttribute('title') || el.textContent);
      if (text) cols.push(text);
    }
    if (!cols.length) {
      const secondary = row.querySelector('.secondary-flex-columns') || row.querySelector('.byline');
      const text = secondary ? clean(secondary.textContent) : '';
      if (text) cols = [text];
    }
    if (!cols.length) return null;

    const second = cols[0];
    const typeMatch = second.match(TYPE_PREFIX);
    let kind = 'song';
    let artist = '';
    let album = '';

    if (typeMatch) {
      const label = typeMatch[1].toLowerCase();
      if (NON_SONG_TYPES.has(label)) return null;
      kind = label === 'video' ? 'video' : 'song';
      artist = cleanArtist(second.slice(typeMatch[0].length).split(/\s*[•·]\s*/)[0] || '');
    } else {
      artist = cleanArtist(second);
      album = cols[1] || '';
    }
    if (!artist) return null;

    let duration = 0;
    const fixedEls = row.querySelectorAll('.fixed-columns .fixed-column');
    for (const el of fixedEls) {
      duration = parseDuration(el.getAttribute('title') || el.textContent);
      if (duration) break;
    }
    if (!duration) {
      const rowText = clean(row.innerText || '');
      const match = rowText.match(/\b(\d{1,2}:\d{2}(?::\d{2})?)\b/);
      if (match) duration = parseDuration(match[1]);
    }

    return makeSong(videoId, title, artist, album, duration, kind, 'dom');
  }

  function parseCardDom(row) {
    if (!row || !row.querySelector) return null;
    const link = row.querySelector('a.image-wrapper[href*="watch?v="], a.thumbnail-link[href*="watch?v="], a[href*="watch?v="]');
    if (!link) return null;
    const videoId = videoIdFromHref(link.getAttribute('href'));
    if (!videoId) return null;
    const titleEl = row.querySelector('yt-formatted-string.title, .title, .song-title');
    if (!titleEl) return null;
    const title = clean(titleEl.getAttribute('title') || titleEl.textContent);
    if (!title) return null;
    const subtitleEl = row.querySelector('yt-formatted-string.subtitle, .subtitle, .byline');
    if (!subtitleEl) return null;
    const second = clean(subtitleEl.getAttribute('title') || subtitleEl.textContent);
    return parseCardFields(title, second, videoId, '', 'dom');
  }

  function parseRow(row) {
    if (!row) return null;
    const tag = String(row.tagName || '').toUpperCase();
    let raw = null;
    try {
      raw = row.data || null;
    } catch (err) {
      raw = null;
    }

    if (tag === 'YTMUSIC-PLAYER-QUEUE-ITEM') {
      // Queue rows have no watch link in the DOM. Song data comes from the
      // MAIN-world bridge, which can read the element's data property.
      return raw && typeof raw === 'object' ? parseQueueData(raw) : null;
    }

    if (tag === 'YTMUSIC-TWO-ROW-ITEM-RENDERER' || tag === 'YTMUSIC-CARD-SHELF-RENDERER') {
      if (raw && typeof raw === 'object') return parseCardData(raw, 'data');
      return parseCardDom(row);
    }

    let data = null;
    try {
      if (raw) data = raw.musicResponsiveListItemRenderer || raw;
    } catch (err) {
      data = null;
    }
    if (data && typeof data === 'object') {
      const fromData = parseDataRenderer(data);
      if (fromData) return fromData;
      if (Array.isArray(data.flexColumns)) return null;
    }
    return parseDomRow(row);
  }

  function parseRows(root) {
    const scope = root && root.querySelectorAll ? root : document;
    const rows = scope.querySelectorAll(ROW_SELECTOR);
    const songs = [];
    for (const row of rows) {
      const song = parseRow(row);
      if (!song) {
        try { row.removeAttribute('data-dtym-key'); } catch (err) {}
        continue;
      }
      try {
        if (row.getAttribute('data-dtym-key') !== song.key) {
          row.setAttribute('data-dtym-key', song.key);
        }
      } catch (err) {}
      songs.push(song);
    }
    return songs;
  }

  return {
    ROW_SELECTOR: ROW_SELECTOR,
    clean: clean,
    foldText: foldText,
    parseDuration: parseDuration,
    videoIdFromHref: videoIdFromHref,
    parseDataRenderer: parseDataRenderer,
    parseDomRow: parseDomRow,
    parseCardData: parseCardData,
    parseCardDom: parseCardDom,
    parseQueueData: parseQueueData,
    parseRow: parseRow,
    parseRows: parseRows
  };
});
