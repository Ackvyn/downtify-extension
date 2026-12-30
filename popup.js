(function () {
  'use strict';

  const api = globalThis.DTYMApi;
  const DEFAULT_SERVER = 'https://downtify.app.ackvyn.org';
  const JOB_STALE_MS = 2 * 60 * 1000;
  const PUSH_STALE_MS = 2 * 60 * 1000;
  let busy = false;
  let likedPollTimer = null;
  let prepareSent = false;

  function $(id) {
    return document.getElementById(id);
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

  function sendTabMessage(tabId, message) {
    return new Promise(function (resolve) {
      try {
        chrome.tabs.sendMessage(tabId, message, function (response) {
          const err = chrome.runtime.lastError;
          if (err) resolve({ ok: false, error: err.message || 'No content script on this tab.' });
          else resolve(response || { ok: false, error: 'No response from the page.' });
        });
      } catch (err) {
        resolve({ ok: false, error: err && err.message ? err.message : 'Could not reach the tab.' });
      }
    });
  }

  function queryActiveTab() {
    return new Promise(function (resolve) {
      try {
        chrome.tabs.query({ active: true, currentWindow: true }, function (tabs) {
          const err = chrome.runtime.lastError;
          resolve(err ? null : (tabs && tabs[0]) || null);
        });
      } catch (err) {
        resolve(null);
      }
    });
  }

  function requestOrigins(origins) {
    return new Promise(function (resolve) {
      try {
        if (!chrome.permissions || !chrome.permissions.request) {
          resolve(true);
          return;
        }
        chrome.permissions.request({ origins: origins }, function (granted) {
          if (chrome.runtime.lastError) resolve(false);
          else resolve(!!granted);
        });
      } catch (err) {
        resolve(false);
      }
    });
  }

  function showBanner(text, kind) {
    const el = $('banner');
    el.textContent = text || '';
    el.dataset.kind = kind || 'error';
    el.hidden = !text;
  }

  function setBusy(value) {
    busy = value;
    const btn = $('login-btn');
    btn.disabled = value;
    btn.textContent = value ? 'Signing in…' : 'Sign in';
  }

  function serverLabel(serverUrl) {
    try {
      const url = new URL(serverUrl);
      return url.host;
    } catch (err) {
      return serverUrl || '';
    }
  }

  function renderSignedOut() {
    $('signed-out').hidden = false;
    $('signed-in').hidden = true;
  }

  function renderSignedIn(cfg) {
    $('signed-out').hidden = true;
    $('signed-in').hidden = false;
    const username = cfg.username || 'Signed in';
    const role = cfg.role ? ' (' + cfg.role + ')' : '';
    $('account-name').textContent = username + role;
    const server = serverLabel(cfg.serverUrl);
    $('account-server').textContent = cfg.serverName ? server + ' · ' + cfg.serverName : server;
    $('status-text').textContent = '';
  }

  async function load() {
    showBanner('');
    const response = await sendMessage({ type: 'getConfig' });
    if (!response || !response.ok) {
      $('server').value = DEFAULT_SERVER;
      renderSignedOut();
      showBanner(response && response.error ? response.error : 'Could not load settings.');
      return;
    }
    $('server').value = response.serverUrl || DEFAULT_SERVER;
    if (!response.signedIn) {
      renderSignedOut();
      return;
    }

    renderSignedIn(response);
    $('status-text').textContent = 'Checking login…';
    const verified = await sendMessage({ type: 'verify' });
    if (verified && verified.ok && verified.signedIn) {
      renderSignedIn(verified);
      $('status-text').textContent = 'Connected.';
    } else if (verified && verified.ok && !verified.signedIn) {
      renderSignedOut();
      showBanner(verified.error || 'Your login expired. Sign in again.');
    } else {
      renderSignedIn(response);
      showBanner(((verified && verified.error) ? verified.error : 'Could not reach Downtify right now.') + ' Your saved login is still there.', 'warn');
    }
  }

  async function handleLogin(event) {
    if (event) event.preventDefault();
    if (busy) return;
    showBanner('');

    let serverUrl;
    try {
      serverUrl = api.normalizeServerUrl($('server').value);
      $('server').value = serverUrl;
    } catch (err) {
      showBanner(err.message || 'That server URL is not valid.');
      return;
    }
    const username = $('username').value.trim();
    const password = $('password').value;
    if (!username || !password) {
      showBanner('Enter your username and password.');
      return;
    }

    const granted = await requestOrigins([api.originPattern(serverUrl)]);
    if (!granted) {
      showBanner('Chrome did not allow access to ' + serverLabel(serverUrl) + '. Click Sign in again and choose Allow.');
      return;
    }

    setBusy(true);
    const response = await sendMessage({
      type: 'login',
      serverUrl: serverUrl,
      username: username,
      password: password
    });
    setBusy(false);

    if (response && response.ok) {
      $('password').value = '';
      renderSignedIn(response);
      showBanner('Signed in to ' + serverLabel(response.serverUrl) + '.', 'ok');
    } else {
      showBanner(response && response.error ? response.error : 'Sign-in failed.');
    }
  }

  async function handleRecheck() {
    showBanner('');
    const tab = await queryActiveTab();
    if (!tab || typeof tab.id !== 'number') {
      showBanner('Open a YouTube Music tab first, then click Recheck.');
      return;
    }
    const response = await sendTabMessage(tab.id, { type: 'refreshPage' });
    if (response && response.ok) showBanner('YouTube Music page rechecked.', 'ok');
    else showBanner('Open a YouTube Music tab first, then click Recheck.');
  }

  async function handleSignOut() {
    showBanner('');
    const response = await sendMessage({ type: 'logout' });
    if (response && response.ok) {
      $('password').value = '';
      $('username').value = '';
      $('server').value = response.serverUrl || DEFAULT_SERVER;
      renderSignedOut();
      showBanner('Signed out.', 'ok');
    } else {
      showBanner(response && response.error ? response.error : 'Could not sign out.');
    }
  }

  function jobIsActive(job) {
    return !!(job && job.status === 'running' && (Date.now() - (Number(job.updatedAt) || 0)) < JOB_STALE_MS);
  }

  function pushJobIsActive(job) {
    return !!(job && job.status === 'running' && (Date.now() - (Number(job.updatedAt) || 0)) < PUSH_STALE_MS);
  }

  function formatWhen(timestamp) {
    try {
      return new Date(timestamp).toLocaleString();
    } catch (err) {
      return '';
    }
  }

  function formatNumber(value) {
    const number = Math.max(0, Math.round(Number(value) || 0));
    return String(number).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  }

  function likedStatusText(data) {
    const job = data.job;
    if (job && job.status === 'running') {
      if (!jobIsActive(job)) {
        return 'Catalog stopped before it finished. Click Re-catalog likes to start again.';
      }
      const loaded = formatNumber(job.loaded);
      const total = Number(job.total) || 0;
      if (job.stage === 'sorting') return 'Setting Sort to ' + (job.sortTarget || 'Oldest first') + '…';
      if (job.stage === 'reloading') return 'Reloading Liked Music…';
      if (job.stage === 'loading') {
        return total
          ? 'Loading liked songs… ' + loaded + ' / ' + formatNumber(total)
          : 'Loading liked songs… ' + loaded;
      }
      if (job.stage === 'saving') return 'Saving liked songs…';
      if (job.stage === 'matching') return 'Checking which liked songs are in Downtify…';
      if (job.stage === 'restoring') return 'Putting the Sort setting back…';
      if (job.stage === 'navigating' || job.stage === 'starting') return 'Opening Liked Music…';
      return 'Cataloging liked songs…';
    }
    if (job && job.status === 'error') {
      return 'Catalog failed: ' + (job.error || 'unknown error');
    }
    if (data.hasCatalog) {
      let text = formatNumber(data.count) + ' liked songs cataloged';
      if (data.indexed) {
        text += ' · ' + formatNumber(data.matchedCount) + ' in Downtify';
      }
      if (data.updatedAt) text += ' · ' + formatWhen(data.updatedAt);
      if (job && job.sortRestoreError) text += ' · Sort was not put back: ' + job.sortRestoreError;
      return text;
    }
    return 'No liked songs cataloged yet.';
  }

  function pushStatusText(job) {
    if (!job) return '';
    const mode = job.mode === 'overwrite' ? 'Overwrite' : 'Append';
    if (job.status === 'running') {
      if (!pushJobIsActive(job)) {
        return 'Push stopped before it finished. Click Push likes to Downtify to try again.';
      }
      if (job.phase === 'preparing') return 'Starting like push…';
      if (job.phase === 'matching') return 'Checking which liked songs are in Downtify…';
      if (job.phase === 'clearing') return 'Removing current Downtify likes…';
      if (job.phase === 'liking') {
        return 'Liking songs in Downtify… ' + formatNumber(job.processed) + ' / ' + formatNumber(job.total);
      }
      return 'Pushing likes…';
    }
    if (job.status === 'error') {
      return 'Push failed: ' + (job.error || 'unknown error');
    }
    let text = mode + ': liked ' + formatNumber(job.liked) + ' of ' + formatNumber(job.total) + ' catalog songs';
    if (job.failed) text += ' · ' + formatNumber(job.failed) + ' failed: ' + (job.error || 'error');
    return text + (job.finishedAt ? ' · ' + formatWhen(job.finishedAt) : '');
  }

  function syncStatusText(state) {
    if (!state || !state.status) return '';
    if (state.status === 'waiting') {
      let text = 'Waiting for ' + formatNumber(state.missing) + ' song' +
        (Number(state.missing) === 1 ? '' : 's') + ' to download before liking (' +
        formatNumber(state.ready) + ' / ' + formatNumber(state.total) + ' ready)';
      if (state.queued) text += ' · queued ' + formatNumber(state.queued);
      if (state.queueFailed) text += ' · ' + formatNumber(state.queueFailed) + ' could not be queued';
      return text + '…';
    }
    if (state.status === 'error') {
      return 'Last sync: ' + (state.error || 'failed') +
        (state.added ? ' · liked ' + formatNumber(state.added) : '') +
        (state.updatedAt ? ' · ' + formatWhen(state.updatedAt) : '');
    }
    let text = 'Last sync: liked ' + formatNumber(state.added) + ' new song' +
      (Number(state.added) === 1 ? '' : 's');
    if (state.already) text += ' · ' + formatNumber(state.already) + ' already liked';
    if (state.failed) text += ' · ' + formatNumber(state.failed) + ' failed';
    if (state.updatedAt) text += ' · ' + formatWhen(state.updatedAt);
    return text;
  }

  function stopLikedPoll() {
    if (!likedPollTimer) return;
    clearInterval(likedPollTimer);
    likedPollTimer = null;
  }

  function startLikedPoll() {
    if (likedPollTimer) return;
    likedPollTimer = setInterval(function () { refreshLiked(); }, 800);
  }

  function renderLiked(data) {
    const active = jobIsActive(data.job);
    const pushActive = pushJobIsActive(data.pushJob);
    const btn = $('liked-btn');
    btn.disabled = active || pushActive;
    btn.textContent = active ? 'Cataloging likes…' : (data.hasCatalog ? 'Re-catalog likes' : 'Catalog likes');
    $('liked-status').textContent = likedStatusText(data);
    const pushBox = $('liked-push');
    pushBox.hidden = !data.hasCatalog;
    const pushBtn = $('push-btn');
    pushBtn.disabled = active || pushActive;
    pushBtn.textContent = pushActive ? 'Pushing likes…' : 'Push likes to Downtify';
    $('push-status').textContent = pushStatusText(data.pushJob);
    const syncBox = $('sync-likes');
    if (syncBox.checked !== !!data.syncEnabled) syncBox.checked = !!data.syncEnabled;
    if (!data.syncEnabled) {
      $('sync-status').textContent = '';
    } else if (data.syncBlocked) {
      $('sync-status').textContent = data.syncBlocked === 'unknown'
        ? 'Sync is paused. Set the Liked Music sort to Newest first to start sync.'
        : 'Sync is paused. Liked Music sort is ' + data.syncBlocked + '. Set it to Newest first to start sync.';
    } else {
      $('sync-status').textContent = syncStatusText(data.syncState);
    }
  }

  async function refreshLiked() {
    const data = await sendMessage({ type: 'getLikedCatalog' });
    if (!data || !data.ok) {
      $('liked-status').textContent = (data && data.error) ? data.error : 'Could not read the liked catalog.';
      stopLikedPoll();
      return;
    }
    renderLiked(data);
    if (data.hasCatalog && !data.indexed && !prepareSent) {
      prepareSent = true;
      $('liked-status').textContent = 'Checking which liked songs are in Downtify…';
      const response = await sendMessage({ type: 'matchLikedCatalog' });
      if (response && !response.ok && response.code !== 'not_signed_in' && response.code !== 'unauthorized') {
        showBanner(response.error || 'Could not check the Downtify library.', 'warn');
      }
      if (!jobIsActive(data.job) && !pushJobIsActive(data.pushJob)) {
        await refreshLiked();
        return;
      }
    }
    if (jobIsActive(data.job) || pushJobIsActive(data.pushJob) ||
      (data.syncEnabled && (data.syncBlocked || (data.syncState && data.syncState.status === 'waiting')))) {
      startLikedPoll();
    } else {
      stopLikedPoll();
    }
  }

  async function handleCatalogLikes() {
    showBanner('');
    $('liked-btn').disabled = true;
    const response = await sendMessage({ type: 'startLikedCatalog' });
    if (!response || !response.ok) {
      showBanner(response && response.error ? response.error : 'Could not start the liked catalog.');
      await refreshLiked();
      return;
    }
    await refreshLiked();
  }

  async function handlePushLikes() {
    showBanner('');
    const checked = document.querySelector('input[name="push-mode"]:checked');
    const mode = checked && checked.value === 'overwrite' ? 'overwrite' : 'append';
    $('push-btn').disabled = true;
    const response = await sendMessage({ type: 'startLikePush', mode: mode });
    if (!response || !response.ok) {
      showBanner(response && response.error ? response.error : 'Could not start the like push.');
      await refreshLiked();
      return;
    }
    await refreshLiked();
  }

  async function handleSyncToggle() {
    const enabled = !!$('sync-likes').checked;
    try {
      await chrome.storage.local.set({ likedSyncEnabled: enabled });
    } catch (err) {
      showBanner('Could not save the sync switch.');
    }
    await refreshLiked();
  }

  function init() {
    $('login-form').addEventListener('submit', handleLogin);
    $('recheck-btn').addEventListener('click', handleRecheck);
    $('signout-btn').addEventListener('click', handleSignOut);
    $('liked-btn').addEventListener('click', handleCatalogLikes);
    $('push-btn').addEventListener('click', handlePushLikes);
    $('sync-likes').addEventListener('change', handleSyncToggle);
    load();
    refreshLiked();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
  else init();
})();
