// Runs in the page's own MAIN world (see manifest.json) — only here can we
// see/patch the page's real fetch/XHR and read response bodies, and read
// whatever global state object the page keeps (if any). webRequest only
// gives URL + type, never bodies; isolated-world content scripts can't see
// page-defined globals at all.
(() => {
  // Starting broad (any disneyplus.com/bamgrid.com fetch/XHR) since we
  // don't know Disney+'s real API endpoints yet — same starting point as
  // the Hulu project. /dust/ is confirmed pure telemetry (Disney's own
  // beacon service, fired 22 times in one short test) — excluded so we're
  // not cloning/reading its body on every single beacon call for no
  // analytical value.
  const WATCH_URL_RE = /(disneyplus\.com|bamgrid\.com)/i;
  const EXCLUDE_URL_RE = /\/dust\//i;
  // The actual video/ad delivery CDN (dssott.com) is deliberately NOT in
  // WATCH_URL_RE — segment files (.mp4/.mp4a) are binary, numerous, and
  // not useful as text. But the .m3u8 PLAYLIST itself is plain text and is
  // where ad-break markers/durations should live (confirmed: the playback
  // handshake returns an "insertion" manifest variant distinct from
  // "complete") — matched separately, scoped to just that one file type.
  const MANIFEST_URL_RE = /dssott\.com.*\.m3u8/i;
  const MAX_BODY_CHARS = 8000;

  function resolveUrl(url) {
    try {
      return new URL(url, location.href).href;
    } catch (e) {
      return String(url);
    }
  }

  function safeBody(body) {
    if (body == null) return null;
    if (typeof body === "string") return body.slice(0, MAX_BODY_CHARS);
    if (body instanceof URLSearchParams) return body.toString().slice(0, MAX_BODY_CHARS);
    return `(non-string body: ${body.constructor ? body.constructor.name : typeof body})`;
  }

  // postMessage doesn't queue for listeners that attach later, and MAIN
  // world / isolated world have completely separate JS globals (window.*
  // set here is invisible to content.js) — learned both the hard way on
  // the Hulu project. The buffer has to live in the DOM, the one thing
  // actually shared between the two worlds.
  const BUFFER_EL_ID = "__disney_ad_skip_buffer__";
  const buffer = [];

  function syncBufferToDom() {
    let el = document.getElementById(BUFFER_EL_ID);
    if (!el) {
      el = document.createElement("script");
      el.type = "application/json";
      el.id = BUFFER_EL_ID;
      (document.documentElement || document.head || document.body).appendChild(el);
    }
    el.textContent = JSON.stringify(buffer);
  }

  function post(entry) {
    const full = { source: "disney-ad-skip-hook", ...entry };
    buffer.push(full);
    syncBufferToDom();
    window.postMessage(full, "*");
  }

  // fetch()
  const origFetch = window.fetch;
  window.fetch = async function (...args) {
    const rawUrl = typeof args[0] === "string" ? args[0] : args[0]?.url || "";
    const url = resolveUrl(rawUrl);
    const method = (args[1]?.method || args[0]?.method || "GET").toUpperCase();
    const requestBody = safeBody(args[1]?.body);
    const isWatched =
      (WATCH_URL_RE.test(url) || MANIFEST_URL_RE.test(url)) && !EXCLUDE_URL_RE.test(url);

    const response = await origFetch.apply(this, args);
    if (isWatched) {
      response
        .clone()
        .text()
        .then((body) => {
          post({
            via: "fetch",
            method,
            url,
            requestBody,
            status: response.status,
            redirected: response.redirected,
            finalUrl: response.url,
            body,
          });
        })
        .catch(() => {});
    }
    return response;
  };

  // XMLHttpRequest
  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    this.__disneyHookUrl = resolveUrl(url);
    this.__disneyHookMethod = (method || "GET").toUpperCase();
    return origOpen.call(this, method, url, ...rest);
  };
  XMLHttpRequest.prototype.send = function (body) {
    if (
      this.__disneyHookUrl &&
      (WATCH_URL_RE.test(this.__disneyHookUrl) || MANIFEST_URL_RE.test(this.__disneyHookUrl)) &&
      !EXCLUDE_URL_RE.test(this.__disneyHookUrl)
    ) {
      const requestBody = safeBody(body);
      const method = this.__disneyHookMethod;
      const url = this.__disneyHookUrl;
      this.addEventListener("loadend", () => {
        post({
          via: "xhr",
          method,
          url,
          requestBody,
          status: this.status,
          finalUrl: this.responseURL || null,
          body: this.responseText || "",
        });
      });
    }
    return origSend.call(this, body);
  };

  // We don't yet know if Disney+ embeds state the way Hulu's Next.js app
  // does (a <script id="__NEXT_DATA__">), uses a global like
  // window.__INITIAL_STATE__/__APOLLO_STATE__, or nothing at all — this
  // polls for several candidates instead of assuming one.
  const STATE_SCRIPT_SELECTORS = [
    "script#__NEXT_DATA__",
    'script[type="application/json"][id]',
    'script[type="application/json"]',
  ];
  const STATE_GLOBAL_NAMES = [
    "__INITIAL_STATE__",
    "__APOLLO_STATE__",
    "__PRELOADED_STATE__",
    "__data",
    "__REDUX_STATE__",
  ];
  const STATE_POLL_INTERVAL_MS = 250;
  const STATE_POLL_TIMEOUT_MS = 8000;
  const stateStart = performance.now();
  const reportedScriptIds = new Set();
  let reportedGlobals = false;

  function pollForEmbeddedState() {
    for (const sel of STATE_SCRIPT_SELECTORS) {
      document.querySelectorAll(sel).forEach((el) => {
        if (el.id === BUFFER_EL_ID) return; // our own buffer, not Disney+'s state
        const key = el.id || sel;
        if (reportedScriptIds.has(key)) return;
        reportedScriptIds.add(key);
        post({
          via: "embedded-state-script",
          selector: sel,
          id: el.id || null,
          url: location.href,
          rawContent: el.outerHTML,
          jsonContent: el.textContent,
        });
      });
    }

    if (!reportedGlobals) {
      const found = STATE_GLOBAL_NAMES.filter((name) => window[name] !== undefined);
      if (found.length > 0) {
        reportedGlobals = true;
        for (const name of found) {
          let serialized;
          try {
            serialized = JSON.stringify(window[name]);
          } catch (e) {
            serialized = `(unserializable: ${e.message})`;
          }
          post({ via: "embedded-state-global", name, url: location.href, jsonContent: serialized });
        }
      }
    }

    if (performance.now() - stateStart < STATE_POLL_TIMEOUT_MS) {
      setTimeout(pollForEmbeddedState, STATE_POLL_INTERVAL_MS);
    }
  }
  pollForEmbeddedState();

  console.log("[disney-watch] page-hook installed");
})();
