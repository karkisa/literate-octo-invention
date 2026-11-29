(() => {
  // Started as pure observation (no clicking/seeking) to learn Disney+'s
  // DOM/player/network behavior before automating anything. Ad-skip logic
  // (checkAdSkip, below) now runs on top of those findings.
  const DIAGNOSTIC_INTERVAL_MS = 1000;
  const NO_VIDEO_LOG_INTERVAL_MS = 15000;
  const AD_TOKEN_RE = /(^|[-_])(ad|ads|advert|commercial|sponsor)([-_]|$)/i;

  function log(message) {
    console.log("[disney-watch]", message);
    try {
      chrome.runtime.sendMessage({ type: "player-log", t: new Date().toISOString(), message }).catch(() => {});
    } catch (e) {
      // extension context invalidated mid-page
    }
  }

  function adLikeClassTokens(el) {
    return Array.from(el.classList || []).filter((c) => AD_TOKEN_RE.test(c));
  }

  // A full session of captures never found a <video> element or any
  // ad-like class via plain document.querySelectorAll — despite confirmed
  // real playback (segment fetches, vevent beacons). The ancestor chain we
  // DID see (media-element-container, btm-media-client, pbx-player-mount —
  // "BAM Tech Media" player naming) points at a Web Component with its own
  // shadow root, which plain querySelectorAll cannot see into at all. This
  // walks every element, and recurses into any *open* shadow root found
  // (closed roots are reported but can't be searched — that's its own
  // finding, not a bug here).
  function collectRoots(root, depth, out) {
    out.push(root);
    if (depth <= 0) return;
    root.querySelectorAll("*").forEach((el) => {
      if (el.shadowRoot) collectRoots(el.shadowRoot, depth - 1, out);
    });
  }

  function allRoots() {
    const roots = [];
    collectRoots(document, 6, roots);
    return roots;
  }

  function deepQuerySelectorAll(selector) {
    const matches = [];
    allRoots().forEach((root) => {
      root.querySelectorAll(selector).forEach((el) => matches.push(el));
    });
    return matches;
  }

  function findAllVideosDeep() {
    return deepQuerySelectorAll("video");
  }

  // findVideoDeep() used to just return videos[0] — if a second, actually-
  // live video exists (real duration, not permanently NaN), that's the one
  // worth seeking, not whichever happened to match first.
  function findVideoDeep() {
    const videos = findAllVideosDeep();
    if (videos.length === 0) return null;
    const real = videos.find((v) => !Number.isNaN(v.duration) && v.duration > 0);
    return real || videos[0];
  }

  const MAIN_PLAYER_ANCESTOR_RE = /pbx-player-mount|btm-media-client|media-element-container|player-lite-container/;

  function isMainPlayerVideo(el) {
    let node = el;
    for (let i = 0; i < 8 && node; i++) {
      if (node.className && MAIN_PLAYER_ANCESTOR_RE.test(String(node.className))) return true;
      node = node.parentElement;
    }
    return false;
  }

  // v.duration reports Infinity for most of an ad's playback (the ad's HLS
  // segment list grows live — classic MSE "unbounded duration" behavior)
  // and only resolves to a real finite number moments before the ad would
  // end anyway. Waiting for a finite duration meant only the ad that
  // happened to resolve early (effectively the last one) ever got skipped.
  // v.buffered is available immediately regardless, so seek to the edge of
  // what's already buffered instead of waiting on duration.
  function getBufferedEnd(v) {
    if (!v.buffered || v.buffered.length === 0) return null;
    return v.buffered.end(v.buffered.length - 1);
  }

  // A real, currently-loaded video: has a src and has buffered *something*.
  // The decoy node confirmed earlier (duration=NaN, src=none, stuck the
  // whole session, zero buffered ranges) never qualifies.
  function getSeekableVideo() {
    const candidates = findAllVideosDeep().filter((v) => v.currentSrc && getBufferedEnd(v) !== null);
    if (candidates.length === 0) return null;
    return candidates.find(isMainPlayerVideo) || candidates[0];
  }

  // Looser than getSeekableVideo() — only requires a real src, not buffered
  // data. Confirmed: "no seekable video yet" (no buffered range) was the
  // dominant wait, often 6+ seconds, even when we already knew the exact
  // ad duration from its manifest well before that. Used only when we
  // trust a fresh manifest-derived duration, testing whether the segments
  // are actually already fetchable even before `buffered` reflects it.
  function getRealVideo() {
    const candidates = findAllVideosDeep().filter((v) => v.currentSrc);
    if (candidates.length === 0) return null;
    return candidates.find(isMainPlayerVideo) || candidates[0];
  }

  // Reports which elements host a shadow root and whether it's open
  // (searchable) or closed (deliberately opaque, even to the page's own
  // other scripts) — tells us immediately whether the deep-scan approach
  // can actually work here, or whether the real player internals are
  // unreachable entirely.
  function scanShadowHosts() {
    const hosts = [];
    document.querySelectorAll("*").forEach((el) => {
      if (el.shadowRoot) hosts.push(`${el.tagName.toLowerCase()}[open]`);
      else if (el.attachShadow && el.shadowRoot === null && /-/.test(el.tagName.toLowerCase())) {
        // custom elements (tag name contains a hyphen) are the only things
        // that can host a shadow root; a null shadowRoot on one of these
        // doesn't prove a closed root exists, just that we can't see one.
      }
    });
    return hosts;
  }

  // Checked: only one iframe exists on the page (Disney's login bridge,
  // unrelated to the player) — ruled out as the video's hiding place. Kept
  // for visibility in case that changes on a different page/account state.
  function scanIframes() {
    const results = [];
    document.querySelectorAll("iframe").forEach((f, i) => {
      const src = f.src || "(no src)";
      try {
        const doc = f.contentDocument;
        if (doc) {
          const videoInside = doc.querySelector("video");
          results.push(
            `iframe[${i}] SAME-ORIGIN src=${src.slice(0, 80)} video=${videoInside ? "FOUND" : "none"}`
          );
        } else {
          results.push(`iframe[${i}] src=${src.slice(0, 80)} contentDocument=null (cross-origin or not yet loaded)`);
        }
      } catch (e) {
        results.push(`iframe[${i}] CROSS-ORIGIN src=${src.slice(0, 80)} (${e && e.message})`);
      }
    });
    return results;
  }

  function scanForAdLikeElements() {
    const matches = [];
    deepQuerySelectorAll("[class]").forEach((el) => {
      const tokens = adLikeClassTokens(el);
      if (tokens.length > 0) matches.push(`${el.tagName.toLowerCase()}.${tokens.join(".")}`);
    });
    return matches;
  }

  function ancestorClassChain(el, depth) {
    const chain = [];
    let node = el;
    for (let i = 0; i < depth && node; i++) {
      chain.push(node.className ? String(node.className).slice(0, 120) : "");
      node = node.parentElement;
    }
    return chain;
  }

  let lastAdScanSnapshot = null;
  let lastAncestorSnapshot = null;
  let lastDiagnosticAt = 0;
  let lastNoVideoLogAt = 0;
  let lastVideoCount = 0;

  function runDiagnostic() {
    const now = Date.now();
    if (now - lastDiagnosticAt < DIAGNOSTIC_INTERVAL_MS) return;
    lastDiagnosticAt = now;
    try {
      runDiagnosticInner();
    } catch (e) {
      log(`runDiagnostic threw: ${e && e.message}`);
    }
  }

  let loggedShadowHosts = false;

  // Confirmed by hand: seeking PAST an ad's position on the timeline
  // *before* reaching it (while still in normal content) skips it cleanly
  // — no stall, because the player never enters that ad asset at all. That
  // needs the ad's position in advance. The <ad-markers> custom element
  // (child of .progress-bar__ad-marker-container) is where the yellow
  // regions should live, but it was empty in a one-time sample — so this
  // tracks it continuously (not just once) to catch it if/when it
  // actually populates, and keeps logging the real click target's markup
  // too since that's a separate thing (main-app-controls-overlay, found
  // via the drag-probe, not this slider).
  let lastAdMarkersSnapshot = null;
  let loggedSeekbarMarkup = false;

  function logSeekbarMarkupOnce() {
    if (loggedSeekbarMarkup) return;
    const marker = deepQuerySelectorAll(".progress-bar__ad-marker-container")[0];
    if (!marker) return;
    loggedSeekbarMarkup = true;
    let node = marker;
    for (let i = 0; i < 4 && node.parentElement; i++) node = node.parentElement;
    log(`[seekbar] ancestor markup (4 levels up from ad-marker-container): ${node.outerHTML.slice(0, 3000)}`);
    log(`[seekbar] marker rect: ${JSON.stringify(marker.getBoundingClientRect())} ancestor rect: ${JSON.stringify(node.getBoundingClientRect())}`);
  }

  // Confirmed: across a whole multi-ad session, the proactive-skip cache's
  // "now" stayed at 0 the entire time, including minutes-long stretches of
  // real playback between ads — never once got a valid non-zero reading.
  // Previous logging only showed this value inside the ad-skip context,
  // never during normal playback, so it's unclear whether the slider isn't
  // being found at all or is being found with a genuinely stuck value.
  // This logs the raw attributes on every change, regardless of ad state.
  let lastRawSliderSnapshot = null;

  function logRawTimelineSliderOnChange() {
    const slider = deepQuerySelectorAll('[role="slider"][aria-label="Timeline"]')[0];
    const snapshot = slider
      ? `found, aria-valuenow="${slider.getAttribute("aria-valuenow")}" aria-valuemax="${slider.getAttribute("aria-valuemax")}" aria-valuetext="${slider.getAttribute("aria-valuetext")}"`
      : "not found";
    if (snapshot === lastRawSliderSnapshot) return;
    lastRawSliderSnapshot = snapshot;
    log(`[timeline-raw] ${snapshot}`);
  }

  function checkAdMarkersPopulated() {
    const adMarkers = deepQuerySelectorAll("ad-markers")[0];
    if (!adMarkers) return;
    const snapshot = adMarkers.innerHTML;
    if (snapshot === lastAdMarkersSnapshot) return;
    lastAdMarkersSnapshot = snapshot;
    const shadowNote = adMarkers.shadowRoot ? `shadowRoot innerHTML: ${adMarkers.shadowRoot.innerHTML.slice(0, 2000)}` : "no open shadowRoot";
    log(`[ad-markers] content changed. light-DOM innerHTML: ${snapshot.slice(0, 1000) || "(empty)"} | ${shadowNote}`);
  }

  function runDiagnosticInner() {
    // checkAdSkip() also runs on its own faster interval (below) — it needs
    // to poll more often than the 1000ms diagnostic tick to chase the
    // buffered edge in small steps instead of one big, stall-prone jump.
    if (!loggedShadowHosts) {
      loggedShadowHosts = true;
      log(`shadow-root hosts found (open, searchable): [${scanShadowHosts().join(", ")}]`);
    }

    logSeekbarMarkupOnce();
    checkAdMarkersPopulated();
    logRawTimelineSliderOnChange();

    const video = findVideoDeep();

    const adScan = scanForAdLikeElements();
    const adScanSnapshot = adScan.join("|");
    if (adScanSnapshot !== lastAdScanSnapshot) {
      log(`ad-like elements changed: [${adScan.join(", ")}]`);
      lastAdScanSnapshot = adScanSnapshot;
    }

    if (video) {
      const chain = ancestorClassChain(video, 5);
      const chainSnapshot = chain.join("||");
      if (chainSnapshot !== lastAncestorSnapshot) {
        log(`video ancestor classes changed: ${JSON.stringify(chain)}`);
        lastAncestorSnapshot = chainSnapshot;
      }

      const allVideos = findAllVideosDeep();
      if (allVideos.length !== lastVideoCount) {
        lastVideoCount = allVideos.length;
        log(`video element count changed: ${allVideos.length}`);
      }
      const states = allVideos
        .map(
          (v, i) =>
            `#${i} currentTime=${v.currentTime.toFixed(2)} duration=${v.duration} paused=${v.paused} ` +
            `mainPlayer=${isMainPlayerVideo(v)} src=${v.currentSrc ? v.currentSrc.slice(0, 80) : "(none)"}`
        )
        .join(" | ");
      log(`diagnostic: ${states}`);
    } else {
      const now = Date.now();
      if (now - lastNoVideoLogAt >= NO_VIDEO_LOG_INTERVAL_MS) {
        lastNoVideoLogAt = now;
        const iframeInfo = scanIframes();
        log(`diagnostic: no <video> element on page yet. iframes=[${iframeInfo.join(" | ") || "none found"}]`);
      }
    }
  }

  // page-hook.js (MAIN world) buffers early messages into a DOM element,
  // not a window property — window.* isn't shared between MAIN and
  // isolated worlds, only the DOM is (confirmed the hard way on Hulu).
  function handleHookMessage(data) {
    if (data.via === "embedded-state-script" || data.via === "embedded-state-global") {
      const label = data.id || data.name || data.selector;
      log(`[embedded-state] found via=${data.via} (${label}) — auto-saving html+json`);
      if (data.rawContent) autoSave("embedded-state-html", data.rawContent, data.url);
      autoSave("embedded-state-json", data.jsonContent, data.url);
      return;
    }

    if (data.via === "player-probe") {
      log(`[player-probe] ${JSON.stringify(data.report)}`);
      return;
    }

    if (data.via === "seek-test") {
      log(`[seek-test] ${JSON.stringify(data.report)}`);
      return;
    }

    // Deliberately NOT auto-saving every one of these as its own file —
    // Disney+'s API has dozens of distinct endpoint shapes (dust,
    // vevent-midpoint, explore-v1.21, ...), and auto-saving each one
    // individually produced 77 files across 27 folders from one test
    // session, each triggering its own download notification. These go
    // into the combined log only, dumped manually via Ctrl+Shift+D.
    // Exception: the .m3u8 manifest and the playback handshake response —
    // both rare (once per video session, not once per API call) and the
    // most likely places ad-break data actually lives. The combined log
    // below truncates every body at 4000 chars, and the playback response
    // is large enough that any ad-break array could be sitting past that
    // cutoff — we've genuinely never seen its full content yet.
    const { via, method, url, requestBody, status, redirected, finalUrl, body } = data;
    // HLS fetches a separate .m3u8 per track (video, each audio language,
    // subtitles, iframe-preview) for every asset — auto-saving all of them
    // produced several files per asset switch. Ad-break timing, if it
    // exists anywhere in a manifest at all, would be on the video track or
    // the master/multivariant playlist, never the audio/subtitle ones —
    // skip those explicitly instead of saving everything.
    const isNonVideoTrack = /AAC_|EAC-3|EAC3|WEBVTT|SUBTITLE_|_iframe/i.test(url) || /AAC_|EAC-3|EAC3|WEBVTT/i.test(body || "");
    if (/\.m3u8(\?|$)/i.test(url) && !isNonVideoTrack) {
      log(`[manifest] captured (video/master track), auto-saving: ${url}`);
      autoSave("manifest", body, url);

      // An HLS VOD manifest lists every segment up front (confirmed:
      // #EXT-X-ENDLIST on every ad manifest captured) — the real total
      // duration is knowable the instant we have this text, not something
      // that needs to "grow" the way video.duration does (that growth is
      // the player's own internal state catching up, not a reflection of
      // what's actually fetchable). For a short ad asset, the segments
      // are plausibly already fetched in a burst by the time we parse
      // this, so seek directly off the manifest instead of waiting on
      // buffered-edge data that lags behind what's really available.
      const parsedDuration = parseM3u8TotalDuration(body);
      if (parsedDuration !== null) {
        log(`[manifest] parsed total duration from #EXTINF: ${parsedDuration.toFixed(2)}s`);
        // Reject anything implausibly long (the show's own manifest, also
        // parsed here) — no single ad asset runs this long, and caching
        // it would send a later seek to a wildly wrong position.
        if (parsedDuration <= AD_MANIFEST_MAX_DURATION_S) {
          lastAdManifestDuration = { duration: parsedDuration, at: Date.now() };
          prefetchTailSegments(body, url);
        }
      }
    }
    if (/\/playback\/ctr-regular/i.test(url)) {
      log(`[playback-response] captured in full, auto-saving: ${url}`);
      autoSave("playback-response", body, url);
    }
    const LOG_PREVIEW_CHARS = 4000;
    log(
      `[response body] via=${via} method=${method} status=${status} url=${url}` +
        `${redirected ? ` REDIRECTED->${finalUrl}` : ""}` +
        `\nREQUEST BODY: ${requestBody}` +
        `\nRESPONSE BODY (preview): ${(body || "").slice(0, LOG_PREVIEW_CHARS)}`
    );
  }

  // The real playing <video> is unreachable (the one findVideoDeep() finds
  // is a decoy — permanently duration=NaN/src=none — and the only iframe on
  // the page is Disney's login bridge, not the player), so we can't force-
  // seek. The one lever we actually have is muting the tab itself, driven by
  // the DOM markers confirmed in the 06:56:26-06:57:32 capture: the ad
  // break is bracketed exactly by div.progress-bar__ad-playing appearing
  // and disappearing. We also look for any real "Skip Ad" control Disney's
  // own player might expose and click it if present — that log is what
  // tells us whether this fallback is even necessary going forward.
  const AD_PLAYING_SELECTOR = ".progress-bar__ad-playing";
  const AD_MARKER_SELECTOR = ".progress-bar__ad-marker-container";
  const AD_OVERLAY_SELECTOR = ".ad-badge-overlay--container";
  const AD_TIME_DISPLAY_SELECTOR = ".ad-badge-overlay__content--time-display";
  const SKIP_TEXT_RE = /skip/i;

  let adActive = false;
  let adMarkerActive = false;
  let mutedByUs = false;

  // --- Ad-seconds-skipped tally ------------------------------------------
  // No on-page element — surfaced only via the toolbar icon's hover
  // tooltip (background.js is the one that can call chrome.action, not a
  // content script). This just detects "a new ad asset's duration became
  // known" and reports the delta; background.js owns the running total
  // and persistence (chrome.storage.local, same pattern as the logs).
  //
  // Counts each DISTINCT ad asset's own length exactly once, using
  // whichever duration figure trySeekPastAd already trusts for that
  // asset. Keyed off currentSrc (a fresh blob: URL per asset) rather than
  // the <video> element itself — a multi-asset pod can reuse the SAME
  // <video> node across assets (just reassigning currentSrc each time),
  // and keying off the element undercounted badly: only the first asset
  // on a given node ever got counted, every later one on that same node
  // was silently skipped.
  const countedAdSrcs = new Set();

  function maybeCountAdDuration(v, durationSeconds) {
    if (!v || !v.currentSrc || countedAdSrcs.has(v.currentSrc)) return;
    if (!isFinite(durationSeconds) || durationSeconds <= 0) return; // not known yet — retry next tick
    countedAdSrcs.add(v.currentSrc);
    try {
      chrome.runtime.sendMessage({ type: "add-ad-tally-seconds", seconds: durationSeconds }).catch(() => {});
    } catch (e) {
      // extension context invalidated mid-page
    }
  }
  let loggedOverlayHtmlThisAd = false;
  let probedPlayerThisAd = false;
  let seekTestRequested = false;

  // Confirmed with continuous tracking (not one-shot samples): the
  // countdown decrements in lockstep with actual elapsed VIDEO playback
  // time, not wall-clock time, and does NOT reset when a new pod-member
  // asset starts — it's the WHOLE POD's remaining time, ticking down by
  // however much video has actually played (including across our own
  // 16x rate boost). That makes it the wrong tool for a per-asset
  // video.currentTime seek (confirmed earlier, reverted), but the right
  // one for the main-timeline proactive click, which already operates in
  // that same whole-pod frame of reference — read once per ad and use it
  // as the exact distance to click ahead, instead of the blind
  // 20/60/150/240s escalation ladder.
  let lastLoggedAdCountdownText = null;
  let adCountdownClickDone = false;

  function trackAdCountdownOnChange() {
    const el = deepQuerySelectorAll(AD_TIME_DISPLAY_SELECTOR)[0];
    const text = el ? (el.textContent || "").trim() : null;
    if (text === lastLoggedAdCountdownText) return;
    lastLoggedAdCountdownText = text;
    const v = getRealVideo();
    const videoState = v ? `currentTime=${v.currentTime.toFixed(2)} duration=${v.duration}` : "(no real video)";
    log(`[ad-countdown] text="${text}" | ${videoState}`);

    if (adCountdownClickDone || !adStartSnapshot || !text) return;
    const m = text.match(/(\d+):(\d{2})/);
    if (!m) return;
    const remaining = parseInt(m[1], 10) * 60 + parseInt(m[2], 10);
    adCountdownClickDone = true;
    const { now, max } = adStartSnapshot;
    const target = Math.min(max, now + remaining + BUFFER_SAFETY_MARGIN_S);
    const fraction = target / max;
    const ok = clickTimelineAtFraction(fraction);
    log(
      `[ad-countdown] precise click using live pod-remaining time: ${now.toFixed(1)}s -> ${target.toFixed(1)}s (of ${max}s, remaining=${remaining}s), clicked=${ok}`
    );
    if (ok) verifyClickLanded("countdown precise click", target);
  }

  // Confirmed a real failure: a video reset to a fresh blob src and played
  // like an ad (currentTime from 0, eventually stalling) while
  // .progress-bar__ad-playing never appeared at all — meaning adActive
  // never became true, so NONE of the reactive mechanisms (rate boost,
  // manifest/buffered seeking, countdown tracking) ever ran, since they're
  // all gated behind it. Checking the overlay too means either signal
  // failing alone no longer leaves us fully blind.
  function isAdPlayingNow() {
    return deepQuerySelectorAll(AD_PLAYING_SELECTOR).length > 0 || deepQuerySelectorAll(AD_OVERLAY_SELECTOR).length > 0;
  }

  function setTabMuted(muted) {
    try {
      chrome.runtime.sendMessage({ type: "set-tab-muted", muted }).catch(() => {});
    } catch (e) {
      // extension context invalidated mid-page
    }
  }

  function findSkipControl() {
    for (const overlay of deepQuerySelectorAll(AD_OVERLAY_SELECTOR)) {
      for (const el of overlay.querySelectorAll("a, button, [role='button']")) {
        const label = `${el.textContent || ""} ${el.getAttribute("aria-label") || ""}`;
        if (SKIP_TEXT_RE.test(label)) return el;
      }
    }
    return null;
  }

  function tryClickSkipControl() {
    const el = findSkipControl();
    if (!el) return false;
    log(`[ad-skip] found a skip control, clicking: ${el.outerHTML.slice(0, 200)}`);
    el.click();
    return true;
  }

  // Tried nudging the real scrubber via dispatched keydown (ArrowRight) on
  // its role="slider" element, hoping to go through Disney's own seek path
  // instead of our direct video.currentTime hack. Confirmed a dead end:
  // aria-valuenow never changed across dozens of attempts in testing
  // (09:19-09:21), meaning the handler likely checks event.isTrusted and
  // ignores synthetic events — and since the events still bubble to
  // document, they may have been triggering an unrelated global keyboard
  // shortcut and fighting with the real seek below. Removed.

  // A single jump straight to the reported duration/buffered edge jumps into
  // territory that isn't actually downloaded yet — confirmed: one such seek
  // stalled the player into a ~96s rebuffer, which ate just as much real
  // time as watching the ad would have. Always clamp to a safety margin
  // behind the buffered edge (never trust `duration` alone — it's a live,
  // growing estimate during an ad, not a fixed endpoint) and re-check often
  // so we keep hopping forward in small, safely-buffered steps instead of
  // committing to one big leap and waiting.
  //
  // Now that we know the proactive timeline clicks never actually do
  // anything (click-verify proved 3 escalating clicks left the slider
  // completely unmoved), this margin is the ONLY real lever left for
  // landing closer to an asset's true end instead of visibly playing
  // through more of it at 16x. Tightened from 2s towards the actual edge —
  // watch the next few logs for a stall (a seek with no further progress
  // for several seconds) before tightening further.
  const BUFFER_SAFETY_MARGIN_S = 0.75;
  const MIN_SKIP_GAP_S = 0.5;

  // Parses total duration straight from a VOD manifest's #EXTINF list — only
  // trusted when #EXT-X-ENDLIST is present (confirms this is the complete,
  // final segment list, not a live/partial one still being appended to).
  function parseM3u8TotalDuration(body) {
    if (!body || !/#EXT-X-ENDLIST/.test(body)) return null;
    const matches = [...body.matchAll(/#EXTINF:([\d.]+)/g)];
    if (matches.length === 0) return null;
    return matches.reduce((sum, m) => sum + parseFloat(m[1]), 0);
  }

  // We know an ad asset's exact end position the instant its manifest
  // arrives, but seeking there is only safe once the browser has actually
  // downloaded that segment — seeking past the buffered edge stalls
  // (confirmed: one such seek caused a ~96s rebuffer). That download is
  // the real source of the visible "fast-forward flash": we react
  // instantly, but the data isn't there yet. Fetching the last couple of
  // segments ourselves, the moment the manifest is captured (well before
  // the player's own loader would normally reach them), warms the
  // browser's ordinary HTTP cache so the player's later request for the
  // same URL is served from cache instead of the network.
  const PREFETCH_TAIL_SEGMENT_COUNT = 2;
  const prefetchedSegmentUrls = new Set();

  function extractSegmentUris(body) {
    return body
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("#"));
  }

  function prefetchTailSegments(body, manifestUrl) {
    const uris = extractSegmentUris(body);
    if (uris.length === 0) return;
    uris.slice(-PREFETCH_TAIL_SEGMENT_COUNT).forEach((uri) => {
      let resolved;
      try {
        resolved = new URL(uri, manifestUrl).href;
      } catch (e) {
        return;
      }
      if (prefetchedSegmentUrls.has(resolved)) return;
      prefetchedSegmentUrls.add(resolved);
      fetch(resolved)
        .then((r) => r.blob())
        .then(() => log(`[prefetch] warmed tail segment: ${resolved.slice(0, 140)}`))
        .catch((e) => log(`[prefetch] failed to warm ${resolved.slice(0, 140)}: ${e && e.message}`));
    });
  }

  // The main show's own manifest (8724.72s for this episode) gets parsed
  // repeatedly too, interleaved with real ad manifests (7-60s range) — if
  // that huge value ever landed in the cache right before an ad started,
  // we'd seek to ~8722s into a 50s ad video. No single ad asset runs this
  // long, so reject anything implausibly large before it's ever cached.
  const AD_MANIFEST_MAX_DURATION_S = 120;
  let lastAdManifestDuration = null; // { duration, at }
  // Confirmed regression at 8000ms: a stale manifest (30.00s) from an
  // earlier pod member stayed "fresh" long enough to get paired with a
  // different 84.06s asset, undershooting the seek to ~1/3 of the way
  // through instead of near the end — worse than not seeking at all.
  // Pulled back towards the original 3000ms; the per-pod persistence
  // idea needs the mismatch guard to actually catch cases like that one
  // before widening this further.
  const MANIFEST_DURATION_FRESH_MS = 5000;
  // That same case (84.06 vs 30.00, ratio ~2.8) slipped through the old
  // 3x threshold uncaught. Tightened so a mismatch this size is rejected.
  // If the video already reports a real duration that wildly disagrees
  // with the cached manifest value, they're probably not the same asset
  // (a later pod member, or a stray show-manifest parse) — don't trust
  // the mismatch, fall back to buffered instead of seeking somewhere
  // clearly wrong for THIS video.
  const MANIFEST_MISMATCH_RATIO = 1.4;

  function trySeekPastAd() {
    const now = Date.now();

    let v;
    let target;
    let source;

    // Reverted: the countdown badge ("0:13", "0:44") is NOT per-asset
    // remaining time — confirmed by logs, every "via countdown" seek
    // this session landed exactly at v.duration (the browser silently
    // clamping our wildly-overshot target), meaning it's the WHOLE POD's
    // remaining time, not this asset's. Using it here also skipped the
    // buffered-edge safety check entirely, and being checked first, it
    // was shadowing the more precise manifest-based seeks below — net
    // regression, not an improvement. If this value gets used at all, it
    // belongs on the main-timeline proactive click (whole-pod frame of
    // reference), not a per-asset video.currentTime seek.
    const manifestFresh = lastAdManifestDuration && now - lastAdManifestDuration.at < MANIFEST_DURATION_FRESH_MS;

    if (manifestFresh) {
      // Don't wait on buffered data at all — we already know the real
      // duration from the manifest, so any real video node with a src is
      // enough to try. If the segments genuinely aren't fetchable yet
      // this will stall same as before; if they are (short ad assets
      // plausibly fetch in a burst), this closes the gap entirely.
      v = getRealVideo();
      // A wider freshness window means the cached manifest might belong
      // to an earlier pod member, not this one — if the video already
      // has its own real duration and it badly disagrees, trust the
      // video over the stale manifest rather than seek somewhere wrong.
      // One-directional on purpose: while buffering, a matching asset's
      // OWN duration grows from a partial reading up toward its true
      // (manifest-confirmed) value — manifest > video.duration during
      // that climb is normal and expected, not a mismatch. Only the
      // other direction (video.duration far EXCEEDS the manifest value)
      // is a real red flag, since growth never overshoots past the true
      // final length — that only happens pairing with a different,
      // longer asset entirely (the 84.06-vs-30.00 case).
      const d = v && v.duration;
      const videoDurationKnown = v && !Number.isNaN(d) && isFinite(d) && d > 0;
      const mismatched = videoDurationKnown && d > lastAdManifestDuration.duration * MANIFEST_MISMATCH_RATIO;
      if (!v || mismatched) {
        v = getSeekableVideo();
        if (!v) return false;
        const bufferedEnd = getBufferedEnd(v);
        if (bufferedEnd === null) return false;
        target = Math.max(0, bufferedEnd - BUFFER_SAFETY_MARGIN_S);
        source = "buffered (manifest mismatch)";
      } else {
        target = Math.max(0, lastAdManifestDuration.duration - BUFFER_SAFETY_MARGIN_S);
        source = "manifest";
      }
    } else {
      v = getSeekableVideo();
      if (!v) return false;
      const bufferedEnd = getBufferedEnd(v);
      if (bufferedEnd === null) return false;
      target = Math.max(0, bufferedEnd - BUFFER_SAFETY_MARGIN_S);
      source = "buffered";
    }

    // Tally this asset's length once we actually know it — reuse whichever
    // duration figure we already trust for THIS seek (the manifest's when
    // that's what we're acting on, v.duration otherwise) rather than taking
    // a second, possibly-inconsistent reading.
    maybeCountAdDuration(v, source === "manifest" ? lastAdManifestDuration.duration : v.duration);

    if (target <= v.currentTime + MIN_SKIP_GAP_S) return true; // nothing new to seek to yet
    log(`[ad-skip] seeking via ${source} ${v.currentTime.toFixed(2)} -> ${target.toFixed(2)} (duration=${v.duration})`);
    v.currentTime = target;
    return true;
  }

  // Seeking only works once something is buffered — on a multi-ad pod, each
  // ad gets a brand-new <video> node, and there's always a gap right after
  // it's created where nothing is buffered yet, so a sliver of it plays
  // untouched (confirmed in the 08:36:25 capture). playbackRate doesn't
  // have that problem: it applies the instant the node exists, whether or
  // not anything is buffered, so it eliminates the gap instead of just
  // shrinking it. A real video (has a src) gets cranked to the browser's
  // max rate for the entire time an ad is active; reset back to 1 the
  // moment it ends, in case it's somehow still the node playing content.
  const AD_PLAYBACK_RATE = 16;

  function setRateOnRealVideos(rate) {
    findAllVideosDeep().forEach((v) => {
      if (!v.currentSrc) return;
      try {
        if (v.playbackRate !== rate) v.playbackRate = rate;
      } catch (e) {
        // some browsers/players reject out-of-range rates — ignore
      }
    });
  }

  // Confirmed by hand: seeking PAST an ad's position before ever reaching
  // it (while still in normal content, via a real click on the scrubber)
  // skips it cleanly — the player never enters that ad asset, so there's
  // nothing to stall. The problem: the Timeline slider's aria-valuenow/
  // valuemax go NaN once an ad is actually active, so we can't read a
  // position to click from at that point. Fix: cache the last VALID
  // position continuously while in normal content, and the instant an ad
  // starts, immediately click the real overlay (main-app-controls-overlay,
  // found via the drag-probe — not the slider itself, which doesn't
  // receive real clicks) at that cached position plus a step forward.
  function getTimelineSliderInfo() {
    const slider = deepQuerySelectorAll('[role="slider"][aria-label="Timeline"]')[0];
    if (!slider) return null;
    const now = parseFloat(slider.getAttribute("aria-valuenow"));
    const max = parseFloat(slider.getAttribute("aria-valuemax"));
    return {
      now: isFinite(now) ? now : null,
      max: isFinite(max) && max > 0 ? max : null,
    };
  }

  function getProgressBarRect() {
    // Confirmed: on one reload the ad had already started 5s before this
    // became available, because it only looked via the ad-marker-container
    // (walking up 4 levels) — tying our readiness check to an ad-specific
    // element meant waiting on something that may not exist until an ad is
    // already imminent. .progress-bar__container is the same element (its
    // direct parent), present as soon as the player UI renders at all, with
    // no dependency on an ad being anywhere nearby yet.
    const direct = deepQuerySelectorAll(".progress-bar__container")[0];
    if (direct) return direct.getBoundingClientRect();
    const marker = deepQuerySelectorAll(".progress-bar__ad-marker-container")[0];
    if (!marker) return null;
    let node = marker;
    for (let i = 0; i < 4 && node.parentElement; i++) node = node.parentElement;
    return node.getBoundingClientRect();
  }

  function clickTimelineAtFraction(fraction) {
    const overlay = document.querySelector("main-app-controls-overlay");
    const rect = getProgressBarRect();
    if (!overlay || !rect || rect.width === 0) return false;
    const clientX = rect.left + rect.width * Math.min(1, Math.max(0, fraction));
    const clientY = rect.top + rect.height / 2;
    const opts = { bubbles: true, cancelable: true, clientX, clientY, view: window, button: 0 };
    overlay.dispatchEvent(new PointerEvent("pointerdown", opts));
    overlay.dispatchEvent(new MouseEvent("mousedown", opts));
    overlay.dispatchEvent(new PointerEvent("pointerup", opts));
    overlay.dispatchEvent(new MouseEvent("mouseup", opts));
    overlay.dispatchEvent(new MouseEvent("click", opts));
    return true;
  }

  // We've never actually confirmed the click lands once an ad is already
  // playing (as opposed to during the marker's lead-in, before the ad
  // overlay appears) — only that dispatchEvent didn't throw. Read the
  // slider back shortly after to tell the two apart: if aria-valuenow is
  // still near where we started, the player ignored the click (plausibly
  // disabling scrubbing during an active ad break, same as most ad-funded
  // players do) rather than our math being wrong.
  const CLICK_VERIFY_DELAY_MS = 500;

  function verifyClickLanded(label, expectedTarget) {
    setTimeout(() => {
      const info = getTimelineSliderInfo();
      const sliderNow = info && info.now !== null ? info.now.toFixed(1) : "NaN/unavailable";
      log(`[click-verify] ${label}: expected ~${expectedTarget.toFixed(1)}s, slider now reads ${sliderNow}`);
    }, CLICK_VERIFY_DELAY_MS);
  }

  // Confirmed working: not starting from a literal 0.0 helps the player
  // skip the pre-roll ad. A fixed 2px offset is a rough stand-in for a
  // small time offset — on an ~870px bar spanning an 8725s movie that's
  // actually ~20s in, not the ~0.5s intended. Use the real fraction for
  // 0.5s when "max" is already known by the time this fires (often is),
  // falling back to the fixed-pixel nudge only when it genuinely isn't.
  const START_NUDGE_TARGET_S = 0.5;
  let triedStartNudge = false;

  function tryNudgeStartPastZero() {
    if (triedStartNudge) return;
    const overlay = document.querySelector("main-app-controls-overlay");
    const rect = getProgressBarRect();
    if (!overlay || !rect || rect.width === 0) return;
    triedStartNudge = true;

    let clientX;
    if (lastKnownMax !== null && lastKnownMax > 0) {
      clientX = rect.left + rect.width * (START_NUDGE_TARGET_S / lastKnownMax);
      log(`[start-nudge] clicking at ${START_NUDGE_TARGET_S}s of ${lastKnownMax}s to avoid a literal 0.0 start`);
    } else {
      clientX = rect.left + 2;
      log("[start-nudge] max unknown yet — falling back to a 2px nudge from the scrubber's left edge");
    }
    const clientY = rect.top + rect.height / 2;
    const opts = { bubbles: true, cancelable: true, clientX, clientY, view: window, button: 0 };
    overlay.dispatchEvent(new PointerEvent("pointerdown", opts));
    overlay.dispatchEvent(new MouseEvent("mousedown", opts));
    overlay.dispatchEvent(new PointerEvent("pointerup", opts));
    overlay.dispatchEvent(new MouseEvent("mouseup", opts));
    overlay.dispatchEvent(new MouseEvent("click", opts));
  }

  // A fixed step isn't enough — confirmed: a +20s click sometimes only
  // relocates us to a later point still inside the same ad pod (one
  // break near the 785s mark got clicked to 805s twice, 12s apart, and
  // stayed visible for ~24s total) rather than past its end, since pod
  // lengths vary and we don't know any given one's length in advance.
  // Snapshot the position once at ad-start, then retry with a bigger jump
  // from that SAME original point (not compounding drift onto wherever we
  // landed) if the ad is still showing a bit later.
  // Confirmed: each escalation is a fresh "cold" seek to an unbuffered
  // position, and the player needs real load time after EVERY one of
  // those — a single-click case resolved in ~1.2s, but a 4-attempt
  // escalation (reaching 240s) still took ~6s after the last click before
  // the ad actually cleared. Repeated escalation pays that load-latency
  // cost over and over instead of avoiding it. Starting bigger on the
  // first attempt trades a bit more overshoot on short ads for a much
  // better chance of resolving in one shot instead of three or four.
  const PROACTIVE_SKIP_STEPS_S = [60, 150, 240];
  let lastKnownNow = null;
  let lastKnownMax = null;
  let adStartSnapshot = null; // { now, max } at the moment this ad started
  let proactiveAttempt = 0;
  let lastProactiveAttemptAt = 0;
  const PROACTIVE_RETRY_MS = 700;

  function tryProactiveSkipPastAd() {
    if (!adStartSnapshot) {
      log("[proactive-skip] ad started but total duration still unknown — can't click ahead of it");
      return false;
    }
    const { now, max } = adStartSnapshot;
    const step = PROACTIVE_SKIP_STEPS_S[Math.min(proactiveAttempt, PROACTIVE_SKIP_STEPS_S.length - 1)];
    const target = Math.min(max, now + step);
    const fraction = target / max;
    const ok = clickTimelineAtFraction(fraction);
    log(
      `[proactive-skip] attempt ${proactiveAttempt + 1}, clicking timeline ahead of the ad: ${now.toFixed(1)}s -> ${target.toFixed(1)}s (of ${max}s), clicked=${ok}`
    );
    if (ok) verifyClickLanded(`proactive attempt ${proactiveAttempt + 1}`, target);
    proactiveAttempt += 1;
    return ok;
  }

  function checkAdSkip() {
    tryNudgeStartPastZero();

    const nowActive = isAdPlayingNow();

    // Keep the cache fresh every tick, including while not in an ad — this
    // is the only time the slider reports real, non-NaN values. "now" and
    // "max" update independently so a brief loss of one doesn't blow away
    // a still-valid reading of the other.
    //
    // Previously rejected a big backward jump in "now" as a suspected
    // glitch unless corroborated by a matching "max" change. That was
    // wrong: a real user dragging the scrubber back towards the start (a
    // perfectly normal, trusted action — confirmed via drag-probe) is
    // ALSO a big backward jump, and the guard was blocking it, leaving a
    // stale cached position that then sent proactive clicks to the wrong
    // spot. Trust every valid reading at face value — no glitch filtering.
    const info = getTimelineSliderInfo();
    if (info) {
      if (info.now !== null) lastKnownNow = info.now;
      if (info.max !== null) lastKnownMax = info.max;
    }

    // One-shot test of the real mediaPlayerApi.seek() path the player
    // probe found — only during confirmed NORMAL playback (never near an
    // ad: a wrong-unit misfire there could make things worse instead of
    // just being a visible +10s blip in normal content), and only once
    // currentTime is comfortably past 0 so a seek forward can't underflow.
    if (!seekTestRequested && !nowActive && deepQuerySelectorAll(AD_MARKER_SELECTOR).length === 0) {
      const v = getRealVideo();
      if (v && v.currentTime > 15) {
        seekTestRequested = true;
        log(`[seek-test] requesting a one-shot +10s seek test via mediaPlayerApi at currentTime=${v.currentTime.toFixed(2)}`);
        try {
          window.postMessage({ source: "disney-ad-skip-seek-test-request" }, "*");
        } catch (e) {
          // extension context invalidated mid-page
        }
      }
    }

    // The marker (.progress-bar__ad-marker-container) consistently appears
    // before .progress-bar__ad-playing does — measured across many ad
    // breaks, the lead time ranges from ~1s to 30+s. Reacting only to
    // ad-playing means the ad has already started rendering by the time we
    // click. Reacting to the marker instead clicks away before the ad ever
    // shows a frame. Tracked separately from adActive, which still gates
    // the mute/rate/seek fallback logic that only makes sense once an ad
    // is genuinely playing.
    const markerNowActive = deepQuerySelectorAll(AD_MARKER_SELECTOR).length > 0;
    if (markerNowActive && !adMarkerActive) {
      adMarkerActive = true;
      // Confirmed in logs: a multi-asset pod makes the marker disappear and
      // reappear for EACH new asset (four "ad marker appeared" lines 6-7s
      // apart for one pod), and this block used to re-snapshot and reset
      // the escalation ladder + countdown-click flag every single time —
      // firing a fresh blind +60s click (and a fresh precise countdown
      // click) per asset, each one competing with whatever the previous
      // one had already landed on. That's the visible multi-jump
      // choppiness. Only arm a NEW snapshot/ladder when there isn't one in
      // flight already — one pod gets one snapshot and one escalation run.
      if (!adStartSnapshot) {
        adStartSnapshot = lastKnownMax !== null ? { now: lastKnownNow !== null ? lastKnownNow : 0, max: lastKnownMax } : null;
        proactiveAttempt = 0;
        adCountdownClickDone = false;
        lastProactiveAttemptAt = Date.now();
        log("[ad-skip] ad marker appeared — clicking ahead before it plays");
        tryProactiveSkipPastAd();
      }
    } else if (!markerNowActive) {
      adMarkerActive = false;
    }

    if (nowActive && !adActive) {
      adActive = true;
      loggedOverlayHtmlThisAd = false;
      probedPlayerThisAd = false;
      log("[ad-skip] ad started — muting tab");
      // Mute for the whole ad, not just as a stopgap when seeking gets
      // stuck — the rate-boost+seek approach always plays SOME compressed
      // frames (there's no version of "fast-forward then seek" that's a
      // silent hard cut), so the audio shouldn't play at 16x either.
      if (!mutedByUs) {
        setTabMuted(true);
        mutedByUs = true;
      }
      // Only snapshot fresh here if the marker trigger above didn't already
      // do it for this same break — avoids resetting proactiveAttempt back
      // to 0 and losing an escalation already in progress.
      if (!adStartSnapshot) {
        adStartSnapshot = lastKnownMax !== null ? { now: lastKnownNow !== null ? lastKnownNow : 0, max: lastKnownMax } : null;
        proactiveAttempt = 0;
        adCountdownClickDone = false;
        lastProactiveAttemptAt = Date.now();
        tryProactiveSkipPastAd();
      }
    } else if (!nowActive && adActive) {
      adActive = false;
      adStartSnapshot = null;
      lastLoggedAdCountdownText = null;
      setRateOnRealVideos(1);
      if (mutedByUs) {
        log("[ad-skip] ad ended — unmuting tab");
        setTabMuted(false);
        mutedByUs = false;
      }
    } else if ((markerNowActive || nowActive) && adStartSnapshot && proactiveAttempt < PROACTIVE_SKIP_STEPS_S.length && !adCountdownClickDone) {
      // Still in the same ad break (or its marker is still up, waiting to
      // start) — the last click didn't clear it. Retry with a bigger jump
      // from the ORIGINAL snapshotted position, not from wherever we ended
      // up. Checking markerNowActive too (not just nowActive/adActive)
      // means we keep escalating during the marker's lead time instead of
      // sitting idle until the ad actually starts. Stop once the precise
      // countdown-based click has fired — a blind ladder click afterward
      // would just override a good landing spot with a worse guess.
      if (Date.now() - lastProactiveAttemptAt >= PROACTIVE_RETRY_MS) {
        lastProactiveAttemptAt = Date.now();
        tryProactiveSkipPastAd();
      }
    }

    if (!adActive) return;

    trackAdCountdownOnChange();

    // Every tick, not just on the start transition — a new pod member's
    // <video> node needs this applied the moment it appears, which can be
    // well after "ad started" already fired for the pod as a whole.
    setRateOnRealVideos(AD_PLAYBACK_RATE);

    if (!loggedOverlayHtmlThisAd) {
      const overlay = deepQuerySelectorAll(AD_OVERLAY_SELECTOR)[0];
      if (overlay) {
        loggedOverlayHtmlThisAd = true;
        log(`[ad-skip] overlay markup (for finding a real skip control next time): ${overlay.outerHTML.slice(0, 1500)}`);
      }
    }

    // Proactive timeline clicks are confirmed dead (click-verify: slider
    // never moved, every attempt). Ask page-hook.js (MAIN world, same
    // context as the page's own code) to look for a real internal seek
    // path instead — once per ad break, not every tick, since it walks
    // DOM/React internals and there's no reason to repeat that 4x/sec.
    if (!probedPlayerThisAd) {
      probedPlayerThisAd = true;
      try {
        window.postMessage({ source: "disney-ad-skip-probe-request" }, "*");
      } catch (e) {
        // extension context invalidated mid-page
      }
    }

    if (tryClickSkipControl()) return;

    // Real skip: seek the actual playing video past the ad, same mechanism
    // as the YouTube extension. Muting is now handled for the whole ad at
    // the start/end transition above, not toggled per seek attempt here —
    // we want it muted throughout the ad, not just while a seek is stuck.
    trySeekPastAd();
  }

  function autoSave(category, content, url) {
    try {
      chrome.runtime
        .sendMessage({ type: "auto-save", category, content, url, t: new Date().toISOString() })
        .catch(() => {});
    } catch (e) {
      // extension context invalidated mid-page
    }
  }

  try {
    const bufferEl = document.getElementById("__disney_ad_skip_buffer__");
    if (bufferEl) JSON.parse(bufferEl.textContent).forEach(handleHookMessage);
  } catch (e) {
    log(`buffer drain failed: ${e && e.message}`);
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    if (event.data?.source !== "disney-ad-skip-hook") return;
    handleHookMessage(event.data);
  });

  // The mutation-callback hook wasn't reliable — two reloads still showed
  // 16s/30s delays despite it. Likely cause: this observer only watches
  // document.body's own subtree, and MutationObservers never cross shadow
  // DOM boundaries, even with subtree:true. The progress bar almost
  // certainly gets created inside one of the custom elements' shadow
  // roots (disney-web-player-ui, main-app-controls-overlay, ...), so this
  // observer likely never actually sees it appear — the nudge was only
  // firing incidentally, whenever some unrelated light-DOM mutation
  // happened to follow. A dedicated fast poll sidesteps that entirely
  // instead of trying to observe every shadow root.
  const START_NUDGE_POLL_MS = 100;
  const startNudgeInterval = setInterval(() => {
    tryNudgeStartPastZero();
    if (triedStartNudge) clearInterval(startNudgeInterval);
  }, START_NUDGE_POLL_MS);

  const observer = new MutationObserver(runDiagnostic);
  observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] });
  setInterval(runDiagnostic, DIAGNOSTIC_INTERVAL_MS);

  const AD_SKIP_CHECK_MS = 250;
  setInterval(() => {
    try {
      checkAdSkip();
    } catch (e) {
      log(`checkAdSkip threw: ${e && e.message}`);
    }
  }, AD_SKIP_CHECK_MS);

  // Passive observation only — never calls preventDefault/stopPropagation,
  // so it can't change how the real drag behaves. Our synthetic keyboard
  // nudge on the role="slider" element did nothing (aria-valuenow never
  // moved, 0/42 attempts), and that element's container carries
  // progress-bar__no-pointer-events — so a real manual drag is likely
  // landing on a different element entirely. This logs exactly what
  // element actually receives pointerdown/pointerup when you do it by
  // hand, plus the Timeline slider's aria-valuenow and the main video's
  // currentTime right before and after, so we can see what actually
  // responds instead of guessing.
  function describeTarget(el) {
    const chain = [];
    let node = el;
    for (let i = 0; i < 6 && node; i++) {
      chain.push(`${node.tagName ? node.tagName.toLowerCase() : "?"}.${node.className ? String(node.className).slice(0, 60) : ""}`);
      node = node.parentElement;
    }
    return chain.join(" < ");
  }

  function snapshotForDragProbe() {
    const slider = deepQuerySelectorAll('[role="slider"][aria-label="Timeline"]')[0];
    const video = findVideoDeep();
    return {
      sliderValueNow: slider ? slider.getAttribute("aria-valuenow") : "(no slider)",
      videoCurrentTime: video ? video.currentTime.toFixed(2) : "(no video)",
    };
  }

  let dragProbeStart = null;

  document.addEventListener(
    "pointerdown",
    (e) => {
      dragProbeStart = snapshotForDragProbe();
      log(
        `[drag-probe] pointerdown isTrusted=${e.isTrusted} at (${e.clientX},${e.clientY}) target=${describeTarget(e.target)} before=${JSON.stringify(dragProbeStart)}`
      );
    },
    true
  );

  document.addEventListener(
    "pointerup",
    (e) => {
      const after = snapshotForDragProbe();
      log(
        `[drag-probe] pointerup isTrusted=${e.isTrusted} at (${e.clientX},${e.clientY}) target=${describeTarget(e.target)} before=${JSON.stringify(dragProbeStart)} after=${JSON.stringify(after)}`
      );
      dragProbeStart = null;
    },
    true
  );

  log("content script loaded on " + location.href);
})();
