# Open investigation: a real (non-DOM) seek path

## Why

The current skip mechanism (manifest/buffered-edge seek on the per-asset
`<video>`, 16x `playbackRate`, tail-segment prefetch) always plays *some*
compressed frames of an ad before landing near its end — there's no version
of "fast-forward then seek" that's a silent hard cut. A genuine instant
"skip" (zero visible frames) requires seeking the player's real internal
state directly, before the ad asset ever starts rendering.

Proactive synthetic DOM clicks on the timeline (`main-app-controls-overlay`,
dispatched `PointerEvent`/`MouseEvent`) are **confirmed dead** — a
`click-verify` readback (log the slider's real position ~500ms after every
click) showed the slider completely unmoved across every attempt tested
(ladder clicks at +60/150/240s, and the countdown-based "precise" click),
including clicks fired both before and during an active ad. Almost
certainly the player checks `isTrusted` and ignores synthetic events, the
same root cause already confirmed earlier for a dead synthetic-keyboard
seek attempt.

## What was found

A diagnostic probe (previously in `page-hook.js`, removed for cleanliness —
full code is preserved at git commit `6ff20a0`) scanned the page's own
MAIN-world JS for anything duck-typed as a real seek API (an object with
live `.seek` + `.scrub` functions), rather than trusting name matches
alone. It surfaced:

- **`window["playback-session"]`** — a module-federation export:
  `{ HiveError, PlaybackSession, buildProductSeekableRangeInput,
  computeProductSeekableRange, inferProductSeekableRangeScenario,
  timelineSeekableRangeFromCore }`. `PlaybackSession` is a class (not an
  instance) whose prototype includes: `initialize, prepare, start,
  activate, deactivate, move, attachVideoContainer, attachVideoElement,
  pause, seek, scrub, onClick, release, getThumbnailManager,
  playbackSessionState, markers, programs, breaks, timeline,
  mediaPreferences, mediaAvailability, mediaCurrent, volume, muted, ...`.
  `breaks` is almost certainly ad-break data straight from the source of
  truth.
- **`window["playback-service"]`** — `{ PlaybackService,
  debugOverlayManager }`. `PlaybackService.prototype` has
  `createPlaybackSession` (so it's the factory). `debugOverlayManager`
  tracks sessions by id for its own debug UI (`currentSessionId`,
  `sessionIds`, `sessions`) — **checked and empty** (`sessions: {}`,
  `currentSessionId: null`) unless the debug overlay is manually toggled on
  somewhere in the player UI; not a usable lead as-is.
- **`window.__HivePlayerInstanceId`** — confirms the internal player
  framework is named "Hive".
- **The live instance** — found via duck-typing (not name matching):
  `document.querySelector("disney-web-player-ui").mediaPlayerApi`, a plain
  own property on that custom element. Its methods:
  ```js
  mediaPlayerApi.seek  = (n) => { let r = Af(n); /* debug log */ dispatch(r); }
  mediaPlayerApi.scrub = (n) => { let r = Nf(n); /* debug log */ dispatch(r); }
  mediaPlayerApi.timeline -> { addMarker, removeMarker, info, markers, scrubPreview }
  ```
  This dispatches through the app's own Redux-style store — a real
  internal call, not a synthetic DOM event, so it shouldn't hit the same
  `isTrusted` wall.

## What was tested (negative result)

One safe, one-shot test: during normal (non-ad) playback only, called
`mediaPlayerApi.seek(currentTime + 10)` — a bare number, guessing seconds.
Result: no effect. `currentTime` only advanced by normal 1x playback over
the readback window (~0.6s over 800ms), not a jump to `currentTime + 10`.

So either:
- the argument shape is wrong (an object like `{ positionMs }` or similar,
  not a bare number),
- it expects milliseconds, not seconds,
- `.scrub()` needs to be called first (live drag preview) with `.seek()` as
  the commit/release call, mimicking a real drag-then-release gesture, or
- some other precondition (e.g. `activate()`/`move()`) needs to run first.

`Af`/`Nf` (the action creators `.seek`/`.scrub` call) are minified
closures captured in that module's scope — not reachable for direct
introspection from outside; the argument shape has to be guessed and
tested, not read off definitively.

## To resume

1. Check out the probe code from commit `6ff20a0` (page-hook.js's
   "Player-internals probe" + "One-shot ... seek test" sections, and the
   matching trigger/log-handler bits in content.js) — `git show
   6ff20a0:page-hook.js` or `git diff 6ff20a0~1 6ff20a0` to see it in full.
2. Try alternate argument shapes for `mediaPlayerApi.seek()`: an object
   (`{ positionMs: n }`, `{ position: n }`), a raw millisecond number, or a
   `.scrub(n)` immediately followed by `.seek(n)`.
3. If that pans out, the target would need to come from the countdown's
   whole-pod-remaining value against the show's own duration (same math
   already computed for the dead proactive click in
   `tryProactiveSkipPastAd`/`trackAdCountdownOnChange`), not a per-asset
   `video.currentTime` seek.
4. `PlaybackSession.prototype.breaks` is worth reading directly too (once a
   live instance is in hand) — it may give exact ad-break boundaries
   without needing the countdown-text-parsing heuristic at all.

## Also noted, not yet acted on

The proactive-click mechanism (`tryProactiveSkipPastAd`, the
marker-triggered escalation ladder, the countdown "precise click") is
still wired into `checkAdSkip()` and still fires every ad break, despite
being confirmed non-functional by the same click-verify evidence above.
It's dead weight (harmless, since nothing it does ever moves anything) but
hasn't been removed — flagged here rather than removed unilaterally since
it's a separate, older subsystem from the probe/seek-test that was just
cleaned up.
