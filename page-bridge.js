/*
 * Runs in the page's MAIN world.
 *
 * YouTube Music keeps each row's real song data in a JavaScript property
 * (row.data). A normal extension content script runs in an isolated world and
 * cannot see that property. This bridge reads it, and sends a plain JSON copy
 * to the isolated content script through window.postMessage.
 */
(function () {
  'use strict';
  if (window.__dtymPageBridgeLoaded) return;
  window.__dtymPageBridgeLoaded = true;

  const TO_CONTENT = 'dtym-page-v1';
  const FROM_CONTENT = 'dtym-content-v1';
  const parser = window.DTYMParser;
  if (!parser) return;

  let lastNonce = '';
  let debounceTimer = null;
  let snapshotTimer = null;
  let lastUrl = location.href;
  let paused = false;

  function setAttr(el, name, value) {
    try {
      if (!value) {
        if (el.hasAttribute(name)) el.removeAttribute(name);
      } else if (el.getAttribute(name) !== value) {
        el.setAttribute(name, value);
      }
    } catch (err) {}
  }

  // The content script runs in an isolated world and cannot read shelf.data.
  // Copy the few playlist fields it needs into plain DOM attributes:
  // data-dtym-list-id, data-dtym-has-cont, data-dtym-cont-token.
  function clearShelfAttrs(shelf) {
    for (const name of ['data-dtym-list-id', 'data-dtym-has-cont', 'data-dtym-cont-token']) {
      try {
        if (shelf.hasAttribute(name)) shelf.removeAttribute(name);
      } catch (err) {}
    }
  }

  function annotatePlaylistShelves() {
    let shelves = [];
    try {
      shelves = document.querySelectorAll('ytmusic-playlist-shelf-renderer');
    } catch (err) {
      return;
    }
    for (const shelf of shelves) {
      try {
        let data = null;
        try { data = shelf.data; } catch (err) { data = null; }
        if (!data || typeof data !== 'object') {
          clearShelfAttrs(shelf);
          continue;
        }
        const listId = data.playlistId ? String(data.playlistId) : '';
        const contents = Array.isArray(data.contents) ? data.contents : null;
        let hasContinuation = '';
        let token = '';
        if (contents) {
          const last = contents[contents.length - 1];
          const cont = last && last.continuationItemRenderer;
          if (cont) {
            hasContinuation = '1';
            const endpoint = cont.continuationEndpoint || {};
            const command = endpoint.continuationCommand || {};
            token = command.token ? String(command.token) : '';
          } else if (contents.length) {
            hasContinuation = '0';
          }
        }
        setAttr(shelf, 'data-dtym-list-id', listId);
        setAttr(shelf, 'data-dtym-has-cont', hasContinuation);
        setAttr(shelf, 'data-dtym-cont-token', token);
      } catch (err) {}
    }
  }

  function buildSnapshot() {
    annotatePlaylistShelves();
    tagOpenMenus();
    let songs = [];
    try {
      songs = parser.parseRows(document);
    } catch (err) {
      songs = [];
    }
    return {
      songs: songs,
      url: location.href,
      title: document.title,
      scannedAt: Date.now()
    };
  }

  function sendSnapshot(nonce) {
    if (paused) return;
    let snapshot;
    try {
      snapshot = buildSnapshot();
    } catch (err) {
      return;
    }
    try {
      window.postMessage(Object.assign({ channel: TO_CONTENT, type: 'songs', nonce: nonce || '' }, snapshot), location.origin);
    } catch (err) {}
  }

  function menuVideoId(popup) {
    let data = null;
    try {
      data = popup.data;
    } catch (err) {
      data = null;
    }
    const items = data && Array.isArray(data.items) ? data.items : [];
    for (const item of items) {
      const download = item && item.menuServiceItemDownloadRenderer;
      const endpoint = download && download.serviceEndpoint && download.serviceEndpoint.offlineVideoEndpoint;
      if (endpoint && typeof endpoint.videoId === 'string' && /^[A-Za-z0-9_-]{11}$/.test(endpoint.videoId)) {
        return endpoint.videoId;
      }
    }

    const ids = new Set();
    function collect(value, depth) {
      if (!value || typeof value !== 'object' || depth > 6) return;
      if (Array.isArray(value)) {
        for (const entry of value) collect(entry, depth + 1);
        return;
      }
      for (const key of Object.keys(value)) {
        const child = value[key];
        if ((key === 'videoId' || key === 'video_id') && typeof child === 'string' && /^[A-Za-z0-9_-]{11}$/.test(child)) {
          ids.add(child);
        } else if (child && typeof child === 'object') {
          collect(child, depth + 1);
        }
      }
    }
    collect(items, 0);
    if (ids.size === 1) return Array.from(ids)[0];

    const link = popup.querySelector('a[href*="watch?v="]');
    if (link) {
      const match = String(link.getAttribute('href') || '').match(/[?&]v=([A-Za-z0-9_-]{11})/);
      if (match) return match[1];
    }
    return '';
  }

  // Tag open song menus with their video id. The isolated content script
  // cannot read popup.data, so it reads this attribute to override the
  // YouTube Download menu item with the Downtify action.
  function tagOpenMenus() {
    let popups = [];
    try {
      popups = document.querySelectorAll('ytmusic-menu-popup-renderer');
    } catch (err) {
      return;
    }
    for (const popup of popups) {
      try {
        const rect = popup.getBoundingClientRect();
        const style = window.getComputedStyle(popup);
        if (rect.width <= 0 || rect.height <= 0 || style.display === 'none' || style.visibility === 'hidden') continue;
        const videoId = menuVideoId(popup);
        if (videoId) {
          if (popup.getAttribute('data-dtym-menu-video') !== videoId) {
            popup.setAttribute('data-dtym-menu-video', videoId);
          }
        } else if (popup.hasAttribute('data-dtym-menu-video')) {
          popup.removeAttribute('data-dtym-menu-video');
        }
      } catch (err) {}
    }
  }

  function cancelScheduledSnapshot() {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (snapshotTimer) {
      if (snapshotTimer.type === 'idle' && typeof cancelIdleCallback === 'function') {
        cancelIdleCallback(snapshotTimer.id);
      } else {
        clearTimeout(snapshotTimer.id);
      }
      snapshotTimer = null;
    }
  }

  // Build snapshots on idle time so a large playlist does not stall the page
  // when the DOM changes. A timeout keeps the snapshot coming on busy pages.
  function schedule(delay) {
    if (paused) return;
    cancelScheduledSnapshot();
    debounceTimer = setTimeout(function () {
      debounceTimer = null;
      if (paused) return;
      const run = function () {
        snapshotTimer = null;
        if (!paused) sendSnapshot(lastNonce);
      };
      if (typeof requestIdleCallback === 'function') {
        const id = requestIdleCallback(run, { timeout: 300 });
        snapshotTimer = { type: 'idle', id: id };
      } else {
        const id = setTimeout(run, 0);
        snapshotTimer = { type: 'timeout', id: id };
      }
    }, typeof delay === 'number' ? delay : 180);
  }

  window.addEventListener('message', function (event) {
    if (event.source !== window) return;
    const message = event.data;
    if (!message || message.channel !== FROM_CONTENT) return;
    if (message.type === 'loading') {
      paused = !!message.active;
      if (paused) {
        cancelScheduledSnapshot();
      } else {
        schedule(120);
      }
      return;
    }
    if (message.type === 'scan' && typeof message.nonce === 'string') {
      lastNonce = message.nonce;
      tagOpenMenus();
      annotatePlaylistShelves();
      schedule(0);
    }
  });

  // Push a fresh snapshot when the page changes. YouTube Music is a SPA, so
  // rows and the URL change without a page reload.
  if (document.body) {
    try {
      const observer = new MutationObserver(function (records) {
        if (paused) return;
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
        if (relevant) schedule();
      });
      observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    } catch (err) {}
  }

  window.addEventListener('yt-navigate-finish', function () {
    schedule(250);
  });

  setInterval(function () {
    // Keep shelf attributes fresh even while snapshots are paused during
    // bulk page scrolling. Reading shelf.data here is cheap.
    annotatePlaylistShelves();
    tagOpenMenus();
    if (location.href === lastUrl) return;
    lastUrl = location.href;
    schedule(250);
  }, 400);

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { schedule(250); }, { once: true });
  } else {
    schedule(250);
  }
})();
