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

  function runDiagnosticInner() {
    // checkAdSkip() also runs on its own faster interval (below) — it needs
    // to poll more often than the 1000ms diagnostic tick to chase the
    // buffered edge in small steps instead of one big, stall-prone jump.
    if (!loggedShadowHosts) {
      loggedShadowHosts = true;
      log(`shadow-root hosts found (open, searchable): [${scanShadowHosts().join(", ")}]`);
    }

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
  const AD_OVERLAY_SELECTOR = ".ad-badge-overlay--container";
  const SKIP_TEXT_RE = /skip/i;

  let adActive = false;
  let mutedByUs = false;
  let loggedOverlayHtmlThisAd = false;

  function isAdPlayingNow() {
    return deepQuerySelectorAll(AD_PLAYING_SELECTOR).length > 0;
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

  // A single jump straight to the reported duration/buffered edge jumps into
  // territory that isn't actually downloaded yet — confirmed: one such seek
  // stalled the player into a ~96s rebuffer, which ate just as much real
  // time as watching the ad would have. Always clamp to a safety margin
  // behind the buffered edge (never trust `duration` alone — it's a live,
  // growing estimate during an ad, not a fixed endpoint) and re-check often
  // so we keep hopping forward in small, safely-buffered steps instead of
  // committing to one big leap and waiting.
  const BUFFER_SAFETY_MARGIN_S = 2;
  const MIN_SKIP_GAP_S = 1;
  let lastSeekAttemptAt = 0;
  const SEEK_RETRY_MS = 250;

  function trySeekPastAd() {
    const now = Date.now();
    if (now - lastSeekAttemptAt < SEEK_RETRY_MS) return false;
    lastSeekAttemptAt = now;

    const v = getSeekableVideo();
    if (!v) return false;

    const bufferedEnd = getBufferedEnd(v);
    if (bufferedEnd === null) return false;
    const target = Math.max(0, bufferedEnd - BUFFER_SAFETY_MARGIN_S);

    if (target <= v.currentTime + MIN_SKIP_GAP_S) return true; // nothing new buffered yet
    log(`[ad-skip] seeking ${v.currentTime.toFixed(2)} -> ${target.toFixed(2)} (duration=${v.duration})`);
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

  function checkAdSkip() {
    const nowActive = isAdPlayingNow();

    if (nowActive && !adActive) {
      adActive = true;
      loggedOverlayHtmlThisAd = false;
      log("[ad-skip] ad started");
    } else if (!nowActive && adActive) {
      adActive = false;
      setRateOnRealVideos(1);
      if (mutedByUs) {
        log("[ad-skip] ad ended — unmuting tab");
        setTabMuted(false);
        mutedByUs = false;
      }
    }

    if (!adActive) return;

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

    if (tryClickSkipControl()) return;

    // Real skip: seek the actual playing video past the ad, same mechanism
    // as the YouTube extension. Only falls back to muting when no seekable
    // video exists yet (so the ad isn't silently left running unskipped).
    const seeked = trySeekPastAd();
    if (!seeked && !mutedByUs) {
      log("[ad-skip] no seekable video yet — muting tab as a stopgap");
      setTabMuted(true);
      mutedByUs = true;
    } else if (seeked && mutedByUs) {
      setTabMuted(false);
      mutedByUs = false;
    }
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

  log("content script loaded on " + location.href);
})();
