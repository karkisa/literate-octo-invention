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

  // --- Player-internals probe --------------------------------------------
  // Proactive timeline clicks are confirmed dead: every synthetic click
  // (ladder + the countdown-precise click) left the real slider completely
  // unmoved, across every ad break tested — almost certainly the player
  // checking isTrusted and ignoring synthetic pointer/mouse events, same
  // root cause already confirmed for the earlier dead keyboard-nudge
  // attempt. The only way left to actually jump the WHOLE pod in one shot
  // (instead of catching each asset individually, right at its own end) is
  // a real, non-DOM seek path: an internal player object/state the page's
  // own code calls into directly. This probes for likely candidates —
  // read-only, doesn't seek anything — and reports back whatever it finds.
  function collectRootsMain(root, depth, out) {
    out.push(root);
    if (depth <= 0) return;
    root.querySelectorAll("*").forEach((el) => {
      if (el.shadowRoot) collectRootsMain(el.shadowRoot, depth - 1, out);
    });
  }

  function deepQueryAllMain(selector) {
    const roots = [];
    collectRootsMain(document, 6, roots);
    const matches = [];
    roots.forEach((root) => root.querySelectorAll(selector).forEach((el) => matches.push(el)));
    return matches;
  }

  const SEEK_LIKE_RE = /seek|scrub|skipto|jumpto|settime|setposition|setcurrenttime/i;
  // Widened after the first probe pass surfaced window.__HivePlayerInstanceId
  // — "Hive" is apparently the internal player framework's own name, not
  // covered by any of the other patterns.
  const PLAYER_GLOBAL_RE = /player|bamtech|dss|qos|playback|hive/i;
  const STD_PROP_RE = /^(constructor|attached|disconnected|connected|adopted)/i;

  function describeValue(v) {
    if (typeof v === "function") return `function ${v.name || "(anonymous)"}`;
    if (v === null) return "null";
    if (Array.isArray(v)) return `array[${v.length}]`;
    const t = typeof v;
    if (t === "object") {
      let keys = [];
      try {
        keys = Object.keys(v).slice(0, 12);
      } catch (e) {}
      return `object{${keys.join(",")}}`;
    }
    return `${t}:${String(v).slice(0, 60)}`;
  }

  // The real PlaybackSession instance is most likely stashed under a prop
  // name that has nothing to do with "seek" at all (e.g. "session" or
  // "playbackSession") — name-regex matching would walk right past it.
  // Detect it by SHAPE instead: anything exposing real .seek AND .scrub
  // functions is, for all practical purposes, the live session. Cache the
  // first one found (module-scope, survives across probe calls) so a
  // later seek-request message doesn't need to re-walk the whole tree.
  let foundPlaybackSession = null;

  function looksLikeSession(v) {
    return !!v && typeof v === "object" && typeof v.seek === "function" && typeof v.scrub === "function";
  }

  function reportSession(v, label, out) {
    if (foundPlaybackSession) return; // only need the first — log once
    foundPlaybackSession = v;
    out.push(`*** FOUND live playback-session candidate at ${label} ***`);
    try {
      out.push(`${label} .seek source: ${v.seek.toString().slice(0, 300)}`);
    } catch (e) {}
    try {
      out.push(`${label} .scrub source: ${v.scrub.toString().slice(0, 300)}`);
    } catch (e) {}
    ["timeline", "breaks", "markers", "playbackSessionState", "mediaCurrent"].forEach((prop) => {
      out.push(`${label}.${prop} -> ${safeAccessMaybeCall(v, prop)}`);
    });
  }

  // Own expando properties (React/Lit/custom-element internals are
  // commonly stashed directly on the node) AND the prototype chain below
  // HTMLElement (exactly where a custom element's own `.seek()`-like
  // method would be defined, if it exposes one as a real class method).
  function scanOwnAndProtoMethods(el, label, out) {
    Object.getOwnPropertyNames(el).forEach((key) => {
      if (/^__react(Fiber|Props|Container|Events)\$/.test(key)) return; // handled separately
      let val;
      try {
        val = el[key];
      } catch (e) {
        return;
      }
      if (!(val instanceof Node) && looksLikeSession(val)) reportSession(val, `${label}.${key} (own)`, out);
      if (typeof val === "function" && SEEK_LIKE_RE.test(key)) {
        out.push(`${label}.${key} (own) -> ${describeValue(val)}`);
      } else if (val && typeof val === "object" && !(val instanceof Node) && SEEK_LIKE_RE.test(key)) {
        out.push(`${label}.${key} (own, object) -> ${describeValue(val)}`);
      }
    });

    let proto = Object.getPrototypeOf(el);
    let depth = 0;
    while (proto && proto !== HTMLElement.prototype && depth < 6) {
      Object.getOwnPropertyNames(proto).forEach((key) => {
        if (STD_PROP_RE.test(key)) return;
        if (SEEK_LIKE_RE.test(key)) {
          const ctorName = (proto.constructor && proto.constructor.name) || "?";
          out.push(`${label}.${key} (prototype of ${ctorName}) -> likely method`);
        }
      });
      proto = Object.getPrototypeOf(proto);
      depth += 1;
    }
  }

  // React keeps its fiber tree on the DOM node itself via an expando key
  // (__reactFiber$<random>). Walking .return climbs from this element up
  // through every ancestor component, and memoizedProps/memoizedState is
  // where a real seek/scrub callback the component was handed would live —
  // calling that directly (not faking a DOM event) is the actual app logic
  // running, so it shouldn't hit whatever isTrusted-style gate is killing
  // our synthetic clicks.
  function scanReactFiber(el, label, out) {
    const fiberKey = Object.getOwnPropertyNames(el).find((k) => /^__reactFiber\$/.test(k));
    if (!fiberKey) {
      out.push(`${label}: no React fiber key found on this node`);
      return;
    }
    let fiber = el[fiberKey];
    let depth = 0;
    const seen = new Set();
    while (fiber && depth < 25) {
      const typeName =
        (fiber.type && (fiber.type.displayName || fiber.type.name)) ||
        (typeof fiber.type === "string" ? fiber.type : null) ||
        "(anonymous)";
      const props = fiber.memoizedProps;
      if (props && typeof props === "object") {
        Object.keys(props).forEach((k) => {
          const dedupeKey = `${typeName}.${k}`;
          if (looksLikeSession(props[k])) reportSession(props[k], `${label} fiber[${depth}] ${typeName}.${k}`, out);
          if (typeof props[k] === "function" && SEEK_LIKE_RE.test(k) && !seen.has(dedupeKey)) {
            seen.add(dedupeKey);
            out.push(`${label} fiber[${depth}] ${typeName}.${k} (prop function) -> ${describeValue(props[k])}`);
          }
        });
      }
      // Hook state is a linked list (memoizedState.next chain), not a
      // plain object — a useCallback/useRef holding a seek function would
      // show up here, not in memoizedProps.
      let hook = fiber.memoizedState;
      let hd = 0;
      while (hook && hd < 15) {
        const hs = hook.memoizedState;
        if (looksLikeSession(hs)) reportSession(hs, `${label} fiber[${depth}] ${typeName} hook[${hd}]`, out);
        if (typeof hs === "function" && SEEK_LIKE_RE.test(hs.name || "")) {
          out.push(`${label} fiber[${depth}] ${typeName} hook[${hd}] -> function ${hs.name}`);
        }
        hook = hook.next;
        hd += 1;
      }
      fiber = fiber.return;
      depth += 1;
    }
  }

  function scanGlobals(out) {
    Object.getOwnPropertyNames(window).forEach((name) => {
      if (!PLAYER_GLOBAL_RE.test(name)) return;
      let val;
      try {
        val = window[name];
      } catch (e) {
        return;
      }
      if (val === undefined || val === null) return;
      if (looksLikeSession(val)) reportSession(val, `window.${name}`, out);
      out.push(`window.${name} -> ${describeValue(val)}`);
    });
  }

  const PROBE_TARGET_SELECTORS = [
    "video",
    "main-app-controls-overlay",
    "btm-media-client",
    "pbx-player-mount",
    "media-element-container",
    "player-lite-container",
    "disney-web-player-ui",
  ];

  // First probe pass found window["playback-session"] (PlaybackSession,
  // buildProductSeekableRangeInput, computeProductSeekableRange,
  // timelineSeekableRangeFromCore, ...) and window["playback-service"]
  // (PlaybackService, debugOverlayManager) — real module-federation exports
  // the page's own player code calls into, not DOM-event-gated. Describing
  // just their top-level keys wasn't enough to know if there's a callable
  // seek method or a live instance to call it on — list the FULL
  // prototype surface (not just seek-filtered names) and any static
  // accessor that might hold a running instance (getInstance/.instance/
  // .current/.default), plus a peek at each seekable-range function's own
  // source so we can tell whether it's even possible to compute a target
  // past the ad, or whether the range itself is intentionally clamped to
  // exclude ad content.
  const KNOWN_MODULE_NAMES = ["playback-session", "playback-service"];
  const INSTANCE_ACCESSOR_NAMES = ["instance", "getInstance", "current", "default", "shared", "singleton"];

  function listAllProps(obj, depth) {
    const names = [];
    let cur = obj;
    let d = 0;
    while (cur && cur !== Object.prototype && cur !== Function.prototype && d < depth) {
      Object.getOwnPropertyNames(cur).forEach((n) => {
        if (!STD_PROP_RE.test(n) && !names.includes(n)) names.push(n);
      });
      cur = Object.getPrototypeOf(cur);
      d += 1;
    }
    return names;
  }

  function describeModuleExport(moduleName, exportName, val, out) {
    const label = `window["${moduleName}"].${exportName}`;
    if (typeof val === "function") {
      const staticProps = listAllProps(val, 1).filter((n) => n !== "prototype");
      const protoProps = val.prototype ? listAllProps(val.prototype, 3) : [];
      out.push(`${label} is a function/class. static props: [${staticProps.join(", ")}]. prototype methods: [${protoProps.join(", ")}]`);
      const instanceAccessor = staticProps.find((n) => INSTANCE_ACCESSOR_NAMES.includes(n));
      if (instanceAccessor) {
        let instanceVal;
        try {
          instanceVal = typeof val[instanceAccessor] === "function" ? val[instanceAccessor]() : val[instanceAccessor];
        } catch (e) {
          instanceVal = `(threw: ${e && e.message})`;
        }
        out.push(`${label}.${instanceAccessor} -> ${describeValue(instanceVal)}`);
        if (instanceVal && typeof instanceVal === "object") {
          out.push(`${label}.${instanceAccessor} own methods: [${listAllProps(Object.getPrototypeOf(instanceVal), 3).join(", ")}]`);
        }
      }
      if (SEEK_LIKE_RE.test(exportName) || protoProps.some((n) => SEEK_LIKE_RE.test(n))) {
        try {
          out.push(`${label} source preview: ${val.toString().slice(0, 300)}`);
        } catch (e) {}
      }
    } else if (val && typeof val === "object") {
      out.push(`${label} is an object. keys: [${Object.keys(val).slice(0, 20).join(", ")}]`);
    }
  }

  function scanKnownPlaybackModules(out) {
    KNOWN_MODULE_NAMES.forEach((moduleName) => {
      let mod;
      try {
        mod = window[moduleName];
      } catch (e) {
        return;
      }
      if (!mod || typeof mod !== "object") return;
      Object.keys(mod).forEach((exportName) => {
        let val;
        try {
          val = mod[exportName];
        } catch (e) {
          return;
        }
        try {
          describeModuleExport(moduleName, exportName, val, out);
        } catch (e) {
          out.push(`window["${moduleName}"].${exportName} threw while describing: ${e && e.message}`);
        }
      });
    });
  }

  // PlaybackSession/PlaybackService are just the CLASSES (no static
  // instance/getInstance accessor was found) — we need a LIVE instance to
  // actually call .seek()/.scrub() on. debugOverlayManager (exported
  // alongside PlaybackService) tracks sessions by id for its own debug UI
  // — currentSessionId + sessions is exactly where a running instance
  // would be registered, so this is the strongest lead to chase first.
  function safeAccessMaybeCall(obj, key) {
    let val;
    try {
      val = obj[key];
    } catch (e) {
      return `(threw accessing ${key}: ${e && e.message})`;
    }
    if (typeof val === "function") {
      try {
        val = val.call(obj);
      } catch (e) {
        return `${key}(...) threw when called: ${e && e.message}`;
      }
    }
    return describeValue(val);
  }

  function scanDebugOverlayManager(out) {
    const svc = window["playback-service"];
    const dom = svc && svc.debugOverlayManager;
    if (!dom) {
      out.push("debugOverlayManager not found on window[\"playback-service\"]");
      return;
    }
    out.push(`debugOverlayManager.currentSessionId -> ${describeValue(dom.currentSessionId)}`);
    out.push(`debugOverlayManager.sessionIds -> ${describeValue(dom.sessionIds)}`);

    const sessions = dom.sessions;
    if (!sessions) {
      out.push("debugOverlayManager.sessions is empty/undefined");
      return;
    }
    const isMap = sessions instanceof Map;
    const keys = isMap ? Array.from(sessions.keys()) : Object.keys(sessions);
    out.push(`debugOverlayManager.sessions (${isMap ? "Map" : "object"}) keys: [${keys.join(", ")}]`);

    keys.slice(0, 3).forEach((k) => {
      const sessionObj = isMap ? sessions.get(k) : sessions[k];
      if (!sessionObj || typeof sessionObj !== "object") {
        out.push(`sessions[${k}] -> ${describeValue(sessionObj)}`);
        return;
      }
      const ownKeys = Object.keys(sessionObj).slice(0, 25);
      const methods = listAllProps(Object.getPrototypeOf(sessionObj), 3);
      out.push(`sessions[${k}] own keys: [${ownKeys.join(", ")}]`);
      out.push(`sessions[${k}] prototype methods: [${methods.join(", ")}]`);
      out.push(`sessions[${k}] has seek=${typeof sessionObj.seek} scrub=${typeof sessionObj.scrub}`);
      ["timeline", "breaks", "markers", "playbackSessionState"].forEach((prop) => {
        out.push(`sessions[${k}].${prop} -> ${safeAccessMaybeCall(sessionObj, prop)}`);
      });
    });
  }

  function runPlayerProbe() {
    const out = [];
    PROBE_TARGET_SELECTORS.forEach((sel) => {
      deepQueryAllMain(sel).forEach((el, i) => {
        const label = `${sel}[${i}]`;
        scanOwnAndProtoMethods(el, label, out);
        scanReactFiber(el, label, out);
      });
    });
    scanGlobals(out);
    scanKnownPlaybackModules(out);
    scanDebugOverlayManager(out);
    post({ via: "player-probe", report: out.length ? out : ["(no seek-like candidates found)"] });
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    if (event.data?.source !== "disney-ad-skip-probe-request") return;
    try {
      runPlayerProbe();
    } catch (e) {
      post({ via: "player-probe", report: [`probe threw: ${e && e.message}`] });
    }
  });

  // One-shot, safe-as-possible test of the real seek path found above
  // (disney-web-player-ui's mediaPlayerApi.seek/.scrub — a genuine Redux-
  // style dispatch, not a synthetic DOM event). We don't yet know whether
  // it expects seconds, milliseconds, or an object, so this only ever
  // runs once, only during normal (non-ad) playback (requested by
  // content.js, which knows ad state), and seeks forward by a small,
  // recoverable +10 — not during an ad, where a wrong-unit misfire could
  // actually make things worse instead of just being a visible blip in
  // normal content.
  function findMediaPlayerApi() {
    const hosts = deepQueryAllMain("disney-web-player-ui");
    for (const el of hosts) {
      if (el.mediaPlayerApi && typeof el.mediaPlayerApi.seek === "function") return el.mediaPlayerApi;
    }
    return null;
  }

  function runSeekTest() {
    const api = findMediaPlayerApi();
    if (!api) {
      post({ via: "seek-test", report: ["mediaPlayerApi not found — can't test"] });
      return;
    }
    const videos = deepQueryAllMain("video").filter((v) => v.currentSrc);
    const v = videos[0];
    if (!v) {
      post({ via: "seek-test", report: ["no real video found — can't test"] });
      return;
    }
    const before = v.currentTime;
    const target = before + 10;
    post({ via: "seek-test", report: [`calling mediaPlayerApi.seek(${target}) — video currentTime before=${before.toFixed(2)}`] });
    try {
      api.seek(target);
    } catch (e) {
      post({ via: "seek-test", report: [`seek(${target}) threw: ${e && e.message}`] });
      return;
    }
    setTimeout(() => {
      const after = v.currentTime;
      post({
        via: "seek-test",
        report: [
          `readback 800ms later: currentTime=${after.toFixed(2)} (before=${before.toFixed(2)}, called seek(${target})) — ` +
            `if after ~= before+10, the argument is seconds; if after is near-zero or wildly different, it's probably ms or a different shape`,
        ],
      });
    }, 800);
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    if (event.data?.source !== "disney-ad-skip-seek-test-request") return;
    try {
      runSeekTest();
    } catch (e) {
      post({ via: "seek-test", report: [`runSeekTest threw: ${e && e.message}`] });
    }
  });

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
