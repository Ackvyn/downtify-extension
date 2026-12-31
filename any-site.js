/* Any-site helper: adds a Downtify download button to .downtify-song-download elements. */
(function () {
  'use strict';

  const TARGET_CLASS = 'downtify-song-download';
  const BUTTON_CLASS = 'downtify-song-download-btn';
  const URL_PATTERN = /https?:\/\/[^\s<>"'`]+/i;
  const TRAILING_PUNCTUATION = /[.,;:!?)\]}]+$/;
  const SUPPORTED_HOSTS = ['youtube.com', 'youtu.be', 'spotify.com', 'soundcloud.com'];

  let scanTimer = null;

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

  function setButtonState(button, label, title, disabled) {
    button.textContent = label;
    button.title = title || '';
    button.disabled = !!disabled;
    button.style.opacity = disabled ? '0.65' : '1';
    button.style.cursor = disabled ? 'default' : 'pointer';
  }

  function resetButton(button) {
    setButtonState(button, 'Download', 'Send this link to Downtify', false);
    button.dataset.state = 'idle';
  }

  function sendUrl(url, button) {
    if (!url) return;
    setButtonState(button, 'Sending…', 'Sending to Downtify', true);
    button.dataset.state = 'sending';
    chrome.runtime.sendMessage({ type: 'downloadUrl', url: url }, function (response) {
      if (chrome.runtime.lastError) {
        setButtonState(button, 'Failed', chrome.runtime.lastError.message || 'Could not reach the extension.', false);
        button.dataset.state = 'error';
        return;
      }
      if (!response || !response.ok) {
        const message = response && response.error ? response.error : 'Could not start the download.';
        setButtonState(button, 'Failed', message, false);
        button.dataset.state = 'error';
        return;
      }
      if (response.state === 'queued') {
        setButtonState(button, 'Queued', 'Download queued in Downtify', false);
        button.dataset.state = 'queued';
      } else if (response.state === 'owned') {
        setButtonState(button, 'In library', 'This song is already in Downtify', false);
        button.dataset.state = 'owned';
      } else {
        resetButton(button);
      }
    });
  }

  function createButton(element) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = BUTTON_CLASS;
    button.setAttribute('aria-label', 'Download with Downtify');
    button.style.marginLeft = '6px';
    button.style.padding = '2px 8px';
    button.style.border = '1px solid currentColor';
    button.style.borderRadius = '999px';
    button.style.background = 'transparent';
    button.style.color = 'inherit';
    button.style.font = 'inherit';
    button.style.fontSize = '0.85em';
    button.style.lineHeight = '1.4';
    button.style.verticalAlign = 'middle';
    button.style.whiteSpace = 'nowrap';
    button.style.cursor = 'pointer';
    button.addEventListener('click', function (event) {
      event.preventDefault();
      event.stopPropagation();
      const url = findFirstUrl(element);
      if (!url) {
        setButtonState(button, 'No link', 'No URL found in this element.', false);
        button.dataset.state = 'error';
        return;
      }
      if (!isSupportedUrl(url)) {
        setButtonState(button, 'Unsupported', 'Only YouTube, Spotify and SoundCloud links are supported.', false);
        button.dataset.state = 'error';
        return;
      }
      sendUrl(url, button);
    });
    element.appendChild(button);
    return button;
  }

  function scanElement(element) {
    if (!(element instanceof Element) || !element.classList.contains(TARGET_CLASS)) return;
    const url = findFirstUrl(element);
    let button = element.querySelector(':scope > .' + BUTTON_CLASS);
    if (!button) {
      button = createButton(element);
    }
    if (!element.dataset.downtifyUrl) element.dataset.downtifyUrl = '';
    if (!url || !isSupportedUrl(url)) {
      if (button.dataset.state === 'idle' || !button.dataset.state || button.dataset.state === 'error') {
        button.hidden = true;
        resetButton(button);
      }
      element.dataset.downtifyUrl = '';
      return;
    }
    button.hidden = false;
    if (element.dataset.downtifyUrl !== url) {
      element.dataset.downtifyUrl = url;
      resetButton(button);
    }
  }

  function scanAll() {
    const targets = document.querySelectorAll('.' + TARGET_CLASS);
    for (const element of targets) scanElement(element);
  }

  function scheduleScan() {
    if (scanTimer) return;
    scanTimer = setTimeout(function () {
      scanTimer = null;
      scanAll();
    }, 150);
  }

  function isOwnNode(node) {
    if (!node) return false;
    if (node.nodeType === Node.ELEMENT_NODE) {
      return node.classList.contains(BUTTON_CLASS) || !!node.closest('.' + BUTTON_CLASS);
    }
    const parent = node.parentElement;
    return !!(parent && parent.closest && parent.closest('.' + BUTTON_CLASS));
  }

  function nodeHasTarget(node) {
    if (!node) return false;
    if (node.nodeType !== Node.ELEMENT_NODE) return false;
    return node.classList.contains(TARGET_CLASS) || !!node.querySelector('.' + TARGET_CLASS);
  }

  const observer = new MutationObserver(function (mutations) {
    for (const mutation of mutations) {
      if (isOwnNode(mutation.target)) continue;
      if (mutation.type === 'childList') {
        let relevant = false;
        for (const node of mutation.addedNodes) {
          if (isOwnNode(node)) continue;
          if (node.nodeType === Node.ELEMENT_NODE && (node.classList.contains(TARGET_CLASS) || node.querySelector('.' + TARGET_CLASS))) {
            relevant = true;
            break;
          }
          const parent = node.parentElement;
          if (parent && parent.closest && parent.closest('.' + TARGET_CLASS)) {
            relevant = true;
            break;
          }
        }
        if (mutation.target instanceof Element && mutation.target.closest && mutation.target.closest('.' + TARGET_CLASS)) {
          relevant = true;
        }
        if (relevant) scheduleScan();
      } else if (mutation.type === 'characterData') {
        const parent = mutation.target.parentElement;
        if (parent && parent.closest && parent.closest('.' + TARGET_CLASS)) scheduleScan();
      } else if (mutation.type === 'attributes') {
        if (nodeHasTarget(mutation.target) || (mutation.target instanceof Element && mutation.target.closest && mutation.target.closest('.' + TARGET_CLASS))) {
          scheduleScan();
        }
      }
    }
  });

  function start() {
    scanAll();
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
