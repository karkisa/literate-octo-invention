# Disney+ Ad Skip

A personal-use browser extension that detects and skips ads on
disneyplus.com, for your own account on your own machine. Not published to
any extension store — load it as an unpacked/temporary extension.

## What it does

- Detects an ad break (DOM markers + the ad overlay badge) as early as
  possible, ideally before it's visible at all.
- Boosts `playbackRate` to 16x and seeks each ad asset close to its own end
  using whatever's fastest available: the HLS manifest's parsed duration,
  the buffered edge, or both.
- Prefetches an ad manifest's last couple of segments the moment it's
  parsed, so the seek lands on data that's already downloaded.
- Mutes the tab for the whole ad break (there's always a brief compressed
  flash of frames — see `INVESTIGATION.md` for why a true zero-frame skip
  isn't solved yet).
- Tracks total ad-seconds skipped; see it by hovering the toolbar icon.
- `Ctrl+Shift+K` dumps the captured network + player log to
  `Downloads/disney-ad-skip-logs/` as JSON, for debugging.

## Install — Chrome / Edge / other Chromium browsers

1. Go to `chrome://extensions`.
2. Turn on **Developer mode** (top-right toggle).
3. Click **Load unpacked**.
4. Select this folder (`disney-ad-skip/` — the one with `manifest.json` at
   its root, **not** the `firefox/` subfolder).
5. Open disneyplus.com and play something with ads.

## Install — Firefox

1. Go to `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on…**.
3. Select `firefox/manifest.json`.
4. Open disneyplus.com and play something with ads.

Firefox note: a temporary add-on is removed when Firefox closes — you'll
need to reload it (same steps) each time you restart the browser.

## After changing any file

Both the Chrome and Firefox copies (`content.js`, `page-hook.js`,
`background.js`) must stay identical — `manifest.json` is the one
intentional difference (`service_worker` vs `scripts`, for MV3 background
script support). After editing a root-level file, copy it into `firefox/`
before reloading:

```
cp content.js page-hook.js background.js firefox/
```

Then reload the extension (chrome://extensions → reload icon, or
re-trigger "Load Temporary Add-on…" in Firefox) and refresh the
disneyplus.com tab.

## Debugging

- Open the page's DevTools console — every log line is prefixed
  `[disney-watch]`.
- `Ctrl+Shift+K` downloads a JSON dump (network requests + the full player
  log) to `Downloads/disney-ad-skip-logs/`.
- See `INVESTIGATION.md` for the current open thread (a real internal
  player seek API that hasn't been proven to work yet) and how to resume
  it.
