# Downtify for YouTube Music

A Chrome extension (Manifest V3) that connects YouTube Music to your [Downtify](https://github.com/Ackvyn) server. It marks songs that are already in your Downtify library, starts downloads for missing songs, and can catalog and sync your YouTube Music **Liked Music** playlist with Downtify likes.

## Features

- **Download links on any site** — add the class `downtify-song-download` to any element that contains a URL. The extension finds the closest non-icon image in or near that element and puts a Downtify badge on it. The badge checks the link first: green check if it is in your library, blue download if it is missing, or a status while it is queued or downloading. Clicking a missing badge sends the link to Downtify. The extension watches the element for changes and checks again when the URL changes. Only YouTube, Spotify, and SoundCloud URLs are accepted.
- **Library badges on YouTube Music** — visible songs show a check mark when they are already in Downtify and a download button when they are missing.
- **Download from the page** — download one song, download all missing songs on the page, or select rows and download them together. Queue progress is shown in the on-page panel.
- **Artist monitoring** — watch an artist page for new releases and automatically download new songs.
- **Liked Music catalog**
  - Sets the Liked Music sort to **Oldest first**, reloads the page, and saves the liked songs in the extension.
  - Puts your original sort back when it is done.
  - Matches every catalog song against your Downtify library. Songs not in Downtify stay in the catalog but are ignored for likes.
  - Existing catalogs from older versions are upgraded in place.
- **Push likes to Downtify**
  - **Append** — keeps your current Downtify likes and adds the missing catalog songs.
  - **Overwrite** — removes all current Downtify likes first, then likes the catalog in order so the newest-liked view matches your liked-song order.
- **Sync likes on the Liked Music page**
  - Uses only the songs already loaded on the page (it does not auto-load more).
  - Waits until the Liked Music sort is **Newest first**; it does not change the sort for you.
  - Reverses the loaded order, likes songs already in Downtify, and queues downloads for missing songs.
  - Likes all songs only after every one is ready, so chronological order is kept.

## Install (unpacked)

1. Download the extension zip from the [Releases](../../releases) page and extract it to a folder.
2. Open `chrome://extensions` in Chrome, Brave, Edge, or another Chromium browser.
3. Turn on **Developer mode**.
4. Click **Load unpacked** and select the extracted folder (the one that contains `manifest.json`).
5. Pin the extension and open its popup to sign in.

To update, replace the folder contents with the new release and click **Reload** on the extension card.

## Sign in

Open the extension popup and enter:

- **Server URL** — your Downtify server, for example `https://downtify.example.com`
- **Username** and **Password**

The password is sent once to create a Downtify app login and is not saved. You can remove the browser device later in Downtify → Settings → Apps. The extension also keeps a browser session so like actions that need a signed-in session work.

## Use

- Open [music.youtube.com](https://music.youtube.com). Songs on the page are checked against your Downtify library.
- Use the on-page **Downtify** panel to download missing songs or monitor an artist.
- Open the popup to:
  - **Catalog likes** — build or refresh the Liked Music catalog. Keep the YouTube Music tab open and signed in.
  - **Push likes to Downtify** — choose Append or Overwrite. This is manual and never runs on its own.
  - **Sync likes on the Liked Music page** — turn the switch on. Keep the Liked Music page open and set its sort to Newest first. Sync checks the loaded songs, queues missing downloads, and likes them when all are ready.

## Files

| File | Purpose |
| --- | --- |
| `manifest.json` | Extension manifest (Manifest V3) |
| `background.js` | Service worker: login, library lookup, downloads, catalog, push and sync jobs |
| `downtify-api.js` | Downtify REST client |
| `content.js` | YouTube Music page script: badges, panel, sort control, catalog and sync checks |
| `any-site.js` | Any-site script: finds `.downtify-song-download` elements and adds a status badge to the nearest image |
| `page-bridge.js` | Reads page data and annotates rows on the page |
| `ytm-parser.js` | Parses YouTube Music rows and titles |
| `popup.html`, `popup.css`, `popup.js` | Popup UI for sign-in and Liked Music controls |
| `icons/` | Extension icons |

## Permissions

- `storage` — saves your sign-in, settings, cache, catalog, and job state locally in the browser.
- `scripting` — injects the page script into YouTube Music tabs.
- `declarativeNetRequestWithHostAccess` — adjusts request headers needed for Downtify session calls.
- Host access to all `http://` and `https://` sites for the any-site download button, and to `https://music.youtube.com/*`. Optional access to your Downtify server.
- The any-site script only reads elements with the `downtify-song-download` class and adds a button to them.

## Notes

- The extension stores a device token and a browser session only on your computer.
- YouTube Music can change its page markup. If badges or the Sort control stop working, the selectors in `content.js`, `page-bridge.js`, and `ytm-parser.js` may need an update.
- This project is not affiliated with YouTube or Google.

## Credits

Built for the Downtify project by Ackvyn.
