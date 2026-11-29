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
  // Confirmed via the separate webRequest-based network log: manifest
  // requests split roughly 28/48 between dssott.com and dssedge.com (a
  // shield/CDN domain) — dssedge.com wasn't matched at all before.
  const MANIFEST_URL_RE = /(dssott|dssedge)\.com.*\.m3u8/i;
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
        // responseText throws unless responseType is '' or 'text' — binary
        // responses (protobuf/arraybuffer, seen on some info-block calls)
        // crashed this listener on every single one of them.
        const isTextAccessible = this.responseType === "" || this.responseType === "text";
        const body = isTextAccessible ? this.responseText || "" : `(non-text response: responseType=${this.responseType})`;
        post({
          via: "xhr",
          method,
          url,
          requestBody,
          status: this.status,
          finalUrl: this.responseURL || null,
          body,
        });
      });
    }
    return origSend.call(this, body);
  };

  // Confirmed via webRequest's network log: 76 real .m3u8 manifest
  // requests happened this session, but zero were ever seen by the
  // fetch/XHR patches above — meaning they're not going through the main
  // thread's fetch/XHR at all. Video players commonly do HLS networking
  // inside a Worker for performance, and a Worker has its own completely
  // separate fetch/XMLHttpRequest, invisible to a main-thread patch no
  // matter how broad. Wrapping every Worker the page creates: fetch the
  // worker's own script synchronously, prepend an equivalent watch/post
  // patch to it, and run that as a blob: URL instead. The worker reports
  // back over a BroadcastChannel (not postMessage) specifically so this
  // never touches the worker's real message protocol with the page —
  // breaking that would risk breaking playback itself.
  const WORKER_HOOK_CHANNEL = "disney-ad-skip-worker-hook";

  function buildWorkerPatchSource() {
    return `(function () {
      var WATCH_URL_RE = ${WATCH_URL_RE.toString()};
      var EXCLUDE_URL_RE = ${EXCLUDE_URL_RE.toString()};
      var MANIFEST_URL_RE = ${MANIFEST_URL_RE.toString()};
      var MAX_BODY_CHARS = ${MAX_BODY_CHARS};
      var channel;
      try { channel = new BroadcastChannel(${JSON.stringify(WORKER_HOOK_CHANNEL)}); } catch (e) { channel = null; }

      function post(entry) {
        if (!channel) return;
        try { channel.postMessage(entry); } catch (e) {}
      }

      function isWatched(url) {
        return (WATCH_URL_RE.test(url) || MANIFEST_URL_RE.test(url)) && !EXCLUDE_URL_RE.test(url);
      }

      if (self.fetch) {
        var origFetch = self.fetch;
        self.fetch = function (input, init) {
          var url = typeof input === "string" ? input : (input && input.url) || "";
          var method = ((init && init.method) || (input && input.method) || "GET").toUpperCase();
          var watched = isWatched(url);
          return origFetch.call(this, input, init).then(function (response) {
            if (watched) {
              response.clone().text().then(function (body) {
                post({ via: "worker-fetch", method: method, url: url, status: response.status, body: body.slice(0, MAX_BODY_CHARS) });
              }).catch(function () {});
            }
            return response;
          });
        };
      }

      if (self.XMLHttpRequest) {
        var OrigXHR = self.XMLHttpRequest;
        var origOpen = OrigXHR.prototype.open;
        var origSend = OrigXHR.prototype.send;
        OrigXHR.prototype.open = function (method, url) {
          this.__hookUrl = url;
          this.__hookMethod = (method || "GET").toUpperCase();
          return origOpen.apply(this, arguments);
        };
        OrigXHR.prototype.send = function (body) {
          var self_ = this;
          if (this.__hookUrl && isWatched(this.__hookUrl)) {
            this.addEventListener("loadend", function () {
              var isTextAccessible = self_.responseType === "" || self_.responseType === "text";
              var respBody = isTextAccessible ? (self_.responseText || "") : "(non-text response)";
              post({ via: "worker-xhr", method: self_.__hookMethod, url: self_.__hookUrl, status: self_.status, body: respBody.slice(0, MAX_BODY_CHARS) });
            });
          }
          return origSend.apply(this, arguments);
        };
      }
    })();
    `;
  }

  // Forward whatever the worker reports into the same post() the rest of
  // this file uses, so content.js's existing handling (manifest parsing,
  // etc.) applies identically regardless of which thread captured it.
  try {
    const workerChannel = new BroadcastChannel(WORKER_HOOK_CHANNEL);
    workerChannel.addEventListener("message", (event) => {
      post(event.data);
    });
  } catch (e) {
    // BroadcastChannel unavailable — worker capture just won't report back
  }

  const OrigWorker = window.Worker;
  if (OrigWorker) {
    window.Worker = function (scriptUrl, options) {
      // Module workers can't have plain code prepended — import/export
      // declarations must be the first statements, so this would be a
      // syntax error. Pass those through unmodified rather than risk
      // breaking the page.
      if (options && options.type === "module") {
        return new OrigWorker(scriptUrl, options);
      }
      try {
        const resolvedUrl = resolveUrl(scriptUrl);
        const xhr = new XMLHttpRequest();
        xhr.open("GET", resolvedUrl, false); // synchronous — only way to stay inside this constructor
        xhr.send(null);
        if (xhr.status < 200 || xhr.status >= 300) throw new Error(`worker script fetch failed: ${xhr.status}`);
        const combinedSource = buildWorkerPatchSource() + "\n" + xhr.responseText;
        const blob = new Blob([combinedSource], { type: "application/javascript" });
        const blobUrl = URL.createObjectURL(blob);
        return new OrigWorker(blobUrl, options);
      } catch (e) {
        console.log(`[disney-watch] [worker-hook] failed to wrap worker, using it unmodified: ${e && e.message}`);
        return new OrigWorker(scriptUrl, options);
      }
    };
    window.Worker.prototype = OrigWorker.prototype;
  }

  // Player-internals probe + mediaPlayerApi seek-test (diagnostic only,
  // never part of the production skip path) were investigated and removed
  // for cleanliness — see INVESTIGATION.md for findings and how to bring
  // them back; the full code is preserved at commit 6ff20a0.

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
