/* Any-site helper: adds a Downtify badge to the image nearest each .downtify-song-download element. */
(function () {
  'use strict';

  const TARGET_CLASS = 'downtify-song-download';
  const BADGE_CLASS = 'downtify-any-badge';
  const URL_PATTERN = /https?:\/\/[^\s<>"'`]+/i;
  const TRAILING_PUNCTUATION = /[.,;:!?)\]}]+$/;
  const SUPPORTED_HOSTS = ['youtube.com', 'youtu.be', 'spotify.com', 'soundcloud.com'];
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const BADGE_SIZE = 22;

  const ICONS = {
    check: ['M9 16.2 4.8 12l-1.4 1.4L9 19 21 7l-1.4-1.4z'],
    download: ['M11 3h2v10.17l3.59-3.58L18 11l-6 6-6-6 1.41-1.41L11 13.17V3z', 'M5 20h14v-2H5v2z'],
    lock: ['M12 2a5 5 0 0 0-5 5v3H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2h-1V7a5 5 0 0 0-5-5zm-3 8V7a3 3 0 1 1 6 0v3H9zm3 3a2 2 0 0 1 1 3.73V18h-2v-1.27A2 2 0 0 1 12 13z'],
    clock: ['M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm1 10.6V6h-2v7.4l5.2 3.1 1-1.7-4.2-2.2z'],
    retry: ['M17.65 6.35A7.95 7.95 0 0 0 12 4V1L7 6l5 5V7a5 5 0 1 1-4.9 6H5.1a7 7 0 1 0 12.55-6.65z'],
    spinner: ['M12 2a10 10 0 0 1 10 10h-2a8 8 0 0 0-8-8V2z']
  };

  const STATE_STYLE = {
    checking: { icon: 'spinner', cls: 'checking', bg: '#5f6368', fg: '#fff' },
    working: { icon: 'spinner', cls: 'working', bg: '#5f6368', fg: '#fff' },
    owned: { icon: 'check', cls: 'owned', bg: '#1e9e54', fg: '#fff' },
    missing: { icon: 'download', cls: 'missing', bg: '#3ea6ff', fg: '#06121f' },
    queued: { icon: 'clock', cls: 'queued', bg: '#fbbc04', fg: '#241a00' },
    downloading: { icon: 'spinner', cls: 'downloading', bg: '#3ea6ff', fg: '#06121f' },
    error: { icon: 'retry', cls: 'error', bg: '#ea4335', fg: '#fff' },
    signedout: { icon: 'lock', cls: 'signedout', bg: '#6b7280', fg: '#fff' }
  };

  const records = new Map();
  let scanTimer = null;
  let pendingForce = false;

  function cleanUrl(raw) {
    return String(raw || '').trim().replace(TRAILING_PUNCTUATION, '');
  }

  function isSupportedUrl(raw) {
    try {
      const parsed = new URL(raw);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
      const host = parsed.hostname.toLowerCase();
      return SUPPORTED_HOSTS.some(function (domain) {
        return host === domain || host.endsWith('.' + domain);
      });
    } catch (error) {
      return false;
    }
  }

  function findFirstUrl(element) {
    const text = String(element.textContent || '');
    const match = text.match(URL_PATTERN);
    return match ? cleanUrl(match[0]) : '';
  }

  function extractVideoId(url) {
    try {
      const parsed = new URL(url);
      const host = parsed.hostname.toLowerCase();
      if (host === 'youtu.be' || host.endsWith('.youtu.be')) {
        return parsed.pathname.split('/').filter(Boolean)[0] || '';
      }
      if (host === 'youtube.com' || host.endsWith('.youtube.com')) {
        return parsed.searchParams.get('v') || '';
      }
    } catch (error) {}
    return '';
  }

  function isIconImage(img) {
    const src = String(img.currentSrc || img.src || img.getAttribute('src') || '');
    if (!src) return true;
    if (/^data:image\/svg/i.test(src) || /image\/svg\+xml/i.test(src)) return true;
    if (/\.svg(?:[?#]|$)/i.test(src)) return true;
    const marker = [
      typeof img.className === 'string' ? img.className : '',
      img.id || '',
      img.getAttribute('alt') || '',
      img.getAttribute('role') || ''
    ].join(' ').toLowerCase();
    if (/(^|[^a-z0-9])(icon|icons|logo|avatar|emoji|sprite|favicon|badge)([^a-z0-9]|$)/.test(marker)) return true;
    if (img.getAttribute('aria-hidden') === 'true') return true;
    const rect = img.getBoundingClientRect();
    const width = rect.width || img.width || Number(img.getAttribute('width')) || 0;
    const height = rect.height || img.height || Number(img.getAttribute('height')) || 0;
    if (width > 0 && height > 0 && Math.max(width, height) < 36) return true;
    if (rect.width === 0 || rect.height === 0) return true;
    return false;
  }

  function centerDistance(a, b) {
    const ax = a.left + a.width / 2;
    const ay = a.top + a.height / 2;
    const bx = b.left + b.width / 2;
    const by = b.top + b.height / 2;
    return Math.sqrt((ax - bx) * (ax - bx) + (ay - by) * (ay - by));
  }

  function findClosestImage(target) {
    const seen = new Set();
    const targetRect = target.getBoundingClientRect();
    let best = null;
    let bestDistance = Infinity;

    function consider(scope) {
      let images;
      try {
        images = scope.querySelectorAll('img');
      } catch (error) {
        return;
      }
      for (const img of images) {
        if (seen.has(img)) continue;
        seen.add(img);
        if (isIconImage(img)) continue;
        const rect = img.getBoundingClientRect();
        const distance = centerDistance(rect, targetRect);
        if (distance < bestDistance) {
          bestDistance = distance;
          best = img;
        }
      }
    }

    consider(target);
    if (best) return best;

    let ancestor = target.parentElement;
    let depth = 0;
    while (ancestor && ancestor !== document.body && ancestor !== document.documentElement && depth < 5) {
      consider(ancestor);
      if (best) return best;
      ancestor = ancestor.parentElement;
      depth++;
    }
    return null;
  }

  function makeIcon(name) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', '14');
    svg.setAttribute('height', '14');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    svg.style.display = 'block';
    svg.style.width = '14px';
    svg.style.height = '14px';
    svg.style.pointerEvents = 'none';
    const paths = ICONS[name] || [];
    for (const d of paths) {
      const path = document.createElementNS(SVG_NS, 'path');
      path.setAttribute('d', d);
      path.setAttribute('fill', 'currentColor');
      svg.appendChild(path);
    }
    if (name === 'spinner' && typeof svg.animate === 'function') {
      try {
        svg.animate(
          [{ transform: 'rotate(0deg)' }, { transform: 'rotate(360deg)' }],
          { duration: 1000, iterations: Infinity }
        );
      } catch (error) {}
    }
    return svg;
  }

  function setActionable(rec, actionable) {
    if (!rec.badge) return;
    rec.badge.style.cursor = actionable ? 'pointer' : 'default';
    rec.badge.dataset.actionable = actionable ? 'true' : 'false';
    rec.badge.style.transform = actionable && rec.hovered ? 'scale(1.12)' : 'none';
  }

  function applyBadgeState(rec, state, label, title) {
    if (!rec.badge) return;
    const style = STATE_STYLE[state] || STATE_STYLE.checking;
    rec.state = state;
    rec.badge.dataset.state = state;
    rec.badge.style.background = style.bg;
    rec.badge.style.color = style.fg;
    rec.badge.title = title || label || '';
    rec.badge.setAttribute('aria-label', label || title || 'Downtify');
    if (rec.badge.dataset.icon !== style.icon) {
      rec.badge.replaceChildren(makeIcon(style.icon));
      rec.badge.dataset.icon = style.icon;
    }
    setActionable(rec, state === 'missing' || state === 'error' || state === 'signedout');
  }

  function setChecking(rec) {
    applyBadgeState(rec, 'checking', 'Checking your Downtify library…', 'Checking your Downtify library…');
  }

  function setOwned(rec, file) {
    const extra = file ? ' (' + file + ')' : '';
    const text = 'In your Downtify library' + extra;
    applyBadgeState(rec, 'owned', text, text);
  }

  function setMissing(rec) {
    const text = 'Download with Downtify';
    applyBadgeState(rec, 'missing', text, text);
  }

  function setError(rec, message) {
    const text = 'Downtify check failed: ' + (message || 'unknown error') + '. Click to try again.';
    applyBadgeState(rec, 'error', text, text);
  }

  function setSignedOut(rec) {
    const text = 'Sign in to Downtify to check links';
    applyBadgeState(rec, 'signedout', text, text);
  }

  function showDownloadError(rec, message) {
    const text = 'Download failed: ' + (message || 'unknown error') + '. Click to try again.';
    applyBadgeState(rec, 'error', text, text);
  }

  function cancelDownloadPoll(rec) {
    if (rec.pollTimer) {
      clearTimeout(rec.pollTimer);
      rec.pollTimer = null;
    }
    rec.downloadToken = (rec.downloadToken || 0) + 1;
  }

  function positionBadge(rec) {
    if (!rec.badge || !rec.img || !rec.badge.isConnected || !rec.img.isConnected) return;
    const host = rec.badge.parentElement;
    if (!host) return;
    const imageRect = rec.img.getBoundingClientRect();
    const hostRect = host.getBoundingClientRect();
    if (!imageRect.width || !imageRect.height) return;
    const inset = 4;
    let left = imageRect.right - hostRect.left + host.scrollLeft - BADGE_SIZE - inset;
    let top = imageRect.bottom - hostRect.top + host.scrollTop - BADGE_SIZE - inset;
    if (host.clientWidth > 0 && imageRect.right > hostRect.right) {
      left = Math.min(left, host.clientWidth - BADGE_SIZE - inset);
    }
    rec.badge.style.left = Math.round(left) + 'px';
    rec.badge.style.top = Math.round(top) + 'px';
  }

  function positionAll() {
    for (const rec of records.values()) positionBadge(rec);
  }

  function pollDownload(rec, url, jobId) {
    const token = rec.downloadToken;
    const key = 'any:' + url;
    rec.pollTimer = setTimeout(function () {
      rec.pollTimer = null;
      if (!records.has(rec.element) || rec.url !== url || rec.downloadToken !== token) return;
      chrome.runtime.sendMessage({
        type: 'checkQueue',
        items: [{ key: key, jobId: jobId || '', videoId: extractVideoId(url) }]
      }, function (response) {
        if (!records.has(rec.element) || rec.url !== url || rec.downloadToken !== token) return;
        if (chrome.runtime.lastError) {
          pollDownload(rec, url, jobId);
          return;
        }
        if (!response || !response.ok) {
          if (response && response.code === 'not_signed_in') {
            setSignedOut(rec);
            return;
          }
          showDownloadError(rec, response && response.error ? response.error : 'Could not check the queue.');
          return;
        }
        const statuses = response.statuses || {};
        const status = statuses[key];
        if (!status) {
          applyBadgeState(rec, 'queued', 'Queued in Downtify', 'Queued in Downtify. Waiting for a download slot.');
          pollDownload(rec, url, jobId);
          return;
        }
        if (status.status === 'done') {
          setOwned(rec, status.filename || '');
          return;
        }
        if (status.status === 'failed' || status.status === 'error') {
          showDownloadError(rec, status.message || 'Downtify could not download this song.');
          return;
        }
        if (status.status === 'downloading') {
          const pct = Math.round(Number(status.progress) || 0);
          const text = pct > 0 ? 'Downloading in Downtify… ' + pct + '%' : 'Downloading in Downtify…';
          applyBadgeState(rec, 'downloading', text, text);
          pollDownload(rec, url, jobId);
          return;
        }
        applyBadgeState(rec, 'queued', 'Queued in Downtify', 'Queued in Downtify. Waiting for a download slot.');
        pollDownload(rec, url, jobId);
      });
    }, 3000);
  }

  function startDownload(rec) {
    if (!rec.url || !isSupportedUrl(rec.url)) return;
    const url = rec.url;
    cancelDownloadPoll(rec);
    const token = rec.downloadToken;
    applyBadgeState(rec, 'working', 'Sending to Downtify…', 'Sending to Downtify…');
    chrome.runtime.sendMessage({ type: 'downloadUrl', url: url }, function (response) {
      if (!records.has(rec.element) || rec.url !== url || rec.downloadToken !== token) return;
      if (chrome.runtime.lastError) {
        showDownloadError(rec, chrome.runtime.lastError.message || 'Could not reach the extension.');
        return;
      }
      if (!response || !response.ok) {
        if (response && response.code === 'not_signed_in') {
          setSignedOut(rec);
          return;
        }
        showDownloadError(rec, response && response.error ? response.error : 'Could not start the download.');
        return;
      }
      if (response.state === 'owned') {
        setOwned(rec, response.file || '');
        return;
      }
      if (response.state === 'queued') {
        applyBadgeState(rec, 'queued', 'Queued in Downtify', 'Queued in Downtify. Waiting for a download slot.');
        pollDownload(rec, url, response.jobId || '');
        return;
      }
      setMissing(rec);
    });
  }

  function checkUrl(rec, url, force) {
    if (!force && rec.checkedUrl === url) return;
    cancelDownloadPoll(rec);
    const token = (rec.checkToken || 0) + 1;
    rec.checkToken = token;
    rec.checkedUrl = url;
    setChecking(rec);
    chrome.runtime.sendMessage({ type: 'checkDownloadUrl', url: url }, function (response) {
      if (!records.has(rec.element) || rec.url !== url || rec.checkToken !== token) return;
      if (chrome.runtime.lastError) {
        rec.checkedUrl = '';
        setError(rec, chrome.runtime.lastError.message || 'Could not reach the extension.');
        return;
      }
      if (response && response.ok) {
        if (response.state === 'owned') setOwned(rec, response.file || '');
        else setMissing(rec);
        return;
      }
      rec.checkedUrl = '';
      if (response && response.code === 'not_signed_in') {
        setSignedOut(rec);
        return;
      }
      setError(rec, response && response.error ? response.error : 'Could not check your Downtify library.');
    });
  }

  function cleanupRecord(rec) {
    cancelDownloadPoll(rec);
    if (rec.badge && rec.badge.parentElement) rec.badge.remove();
    if (rec.changedHost && rec.host && rec.host.isConnected && records.get(rec.element) === rec) {
      const other = Array.from(records.values()).some(function (other) {
        return other !== rec && other.host === rec.host && other.changedHost;
      });
      if (!other) rec.host.style.position = '';
    }
    if (rec.img) {
      rec.img.removeEventListener('load', rec.onImageLoad);
    }
    if (rec.resizeObserver) {
      try { rec.resizeObserver.disconnect(); } catch (error) {}
      rec.resizeObserver = null;
    }
    rec.badge = null;
    rec.img = null;
    rec.host = null;
  }

  function removeRecord(element) {
    const rec = records.get(element);
    if (!rec) return;
    records.delete(element);
    cleanupRecord(rec);
  }

  function bindImage(rec) {
    cleanupRecord(rec);
    const img = findClosestImage(rec.element);
    if (!img) return false;
    let host = img.parentElement;
    if (!host) return false;
    if (host.tagName === 'PICTURE' && host.parentElement) host = host.parentElement;
    let changedHost = false;
    try {
      if (window.getComputedStyle(host).position === 'static') {
        host.style.position = 'relative';
        changedHost = true;
      }
    } catch (error) {}
    const badge = document.createElement('button');
    badge.type = 'button';
    badge.className = BADGE_CLASS;
    badge.style.position = 'absolute';
    badge.style.width = BADGE_SIZE + 'px';
    badge.style.height = BADGE_SIZE + 'px';
    badge.style.margin = '0';
    badge.style.padding = '0';
    badge.style.border = 'none';
    badge.style.borderRadius = '50%';
    badge.style.boxSizing = 'border-box';
    badge.style.display = 'flex';
    badge.style.alignItems = 'center';
    badge.style.justifyContent = 'center';
    badge.style.lineHeight = '0';
    badge.style.zIndex = '9999';
    badge.style.color = '#fff';
    badge.style.background = '#5f6368';
    badge.style.boxShadow = '0 0 0 2px #0f0f0f, 0 2px 6px rgba(0, 0, 0, 0.45)';
    badge.style.transition = 'transform 0.12s ease';
    badge.style.pointerEvents = 'auto';
    badge.dataset.downtifyBadge = '1';
    badge.addEventListener('click', function (event) {
      event.preventDefault();
      event.stopPropagation();
      if (rec.state === 'missing' || rec.state === 'error') {
        if (!rec.url) {
          bindImage(rec);
          checkUrl(rec, findFirstUrl(rec.element), false);
          return;
        }
        startDownload(rec);
      } else if (rec.state === 'signedout') {
        chrome.runtime.sendMessage({ type: 'openOptions' });
      }
    });
    badge.addEventListener('mouseenter', function () {
      rec.hovered = true;
      setActionable(rec, rec.state === 'missing' || rec.state === 'error' || rec.state === 'signedout');
    });
    badge.addEventListener('mouseleave', function () {
      rec.hovered = false;
      setActionable(rec, rec.state === 'missing' || rec.state === 'error' || rec.state === 'signedout');
    });
    host.appendChild(badge);

    rec.badge = badge;
    rec.img = img;
    rec.host = host;
    rec.changedHost = changedHost;
    rec.onImageLoad = function () {
      if (records.has(rec.element)) positionBadge(rec);
    };
    if (!img.complete) img.addEventListener('load', rec.onImageLoad, { once: true });
    if (typeof ResizeObserver === 'function') {
      try {
        rec.resizeObserver = new ResizeObserver(function () { positionBadge(rec); });
        rec.resizeObserver.observe(img);
      } catch (error) {}
    }
    positionBadge(rec);
    requestAnimationFrame(function () {
      if (records.has(rec.element)) positionBadge(rec);
    });
    return true;
  }

  function scanElement(element, force) {
    if (!(element instanceof Element) || !element.classList.contains(TARGET_CLASS)) {
      removeRecord(element);
      return;
    }
    const url = findFirstUrl(element);
    const supported = !!url && isSupportedUrl(url);
    let rec = records.get(element);
    if (!supported) {
      if (rec) removeRecord(element);
      return;
    }
    if (!rec) {
      rec = {
        element: element,
        url: '',
        badge: null,
        img: null,
        host: null,
        changedHost: false,
        state: '',
        checkedUrl: '',
        checkToken: 0,
        downloadToken: 0,
        pollTimer: null,
        hovered: false,
        resizeObserver: null,
        onImageLoad: null
      };
      records.set(element, rec);
    }
    if (rec.url !== url) {
      rec.url = url;
      rec.checkedUrl = '';
      if (!bindImage(rec)) return;
      checkUrl(rec, url, false);
      return;
    }
    if (!rec.badge || !rec.badge.isConnected || !rec.img || !rec.img.isConnected) {
      if (!bindImage(rec)) return;
      setChecking(rec);
      checkUrl(rec, url, true);
      return;
    }
    positionBadge(rec);
    if (force) checkUrl(rec, url, true);
  }

  function scanAll(force) {
    for (const element of Array.from(records.keys())) {
      if (!element.isConnected || !element.classList.contains(TARGET_CLASS)) removeRecord(element);
    }
    const targets = document.querySelectorAll('.' + TARGET_CLASS);
    for (const element of targets) scanElement(element, force);
  }

  function scheduleScan(force) {
    if (force) pendingForce = true;
    if (scanTimer) return;
    scanTimer = setTimeout(function () {
      scanTimer = null;
      const forceNow = pendingForce;
      pendingForce = false;
      scanAll(forceNow);
    }, 200);
  }

  function isOwnNode(node) {
    if (!node) return false;
    if (node.nodeType === Node.ELEMENT_NODE) {
      return node.classList.contains(BADGE_CLASS) || !!node.closest('.' + BADGE_CLASS);
    }
    const parent = node.parentElement;
    return !!(parent && parent.closest && parent.closest('.' + BADGE_CLASS));
  }

  function inTarget(node) {
    if (!node) return false;
    const element = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
    return !!(element && element.closest && element.closest('.' + TARGET_CLASS));
  }

  function nodeHasTarget(node) {
    if (!node || node.nodeType !== Node.ELEMENT_NODE) return false;
    return node.classList.contains(TARGET_CLASS) || !!node.querySelector('.' + TARGET_CLASS);
  }

  const observer = new MutationObserver(function (mutations) {
    for (const mutation of mutations) {
      if (isOwnNode(mutation.target)) continue;
      if (mutation.type === 'childList') {
        let relevant = false;
        let force = false;
        let addedOthers = false;
        let removedOthers = false;
        for (const node of mutation.addedNodes) {
          if (isOwnNode(node)) continue;
          addedOthers = true;
          if (nodeHasTarget(node) || inTarget(node)) {
            relevant = true;
            force = true;
            break;
          }
        }
        for (const node of mutation.removedNodes) {
          if (isOwnNode(node)) continue;
          removedOthers = true;
        }
        if ((addedOthers || removedOthers) && inTarget(mutation.target)) {
          relevant = true;
          force = true;
        }
        if (relevant) scheduleScan(force);
      } else if (mutation.type === 'characterData') {
        const parent = mutation.target.parentElement;
        if (parent && parent.closest && parent.closest('.' + TARGET_CLASS)) {
          scheduleScan(true);
        }
      } else if (mutation.type === 'attributes') {
        if (records.has(mutation.target)) {
          scheduleScan(true);
        } else if (nodeHasTarget(mutation.target)) {
          scheduleScan(true);
        } else if (inTarget(mutation.target)) {
          scheduleScan(true);
        }
      }
    }
  });

  let resizeTimer = null;
  window.addEventListener('resize', function () {
    if (resizeTimer) return;
    resizeTimer = setTimeout(function () {
      resizeTimer = null;
      positionAll();
    }, 150);
  });

  function start() {
    scanAll(false);
    observer.observe(document.documentElement || document, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['class']
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }
})();
