const NETWORK_LOG_KEY = "disneyNetworkLog";
const PLAYER_LOG_KEY = "disneyPlayerLog";
const AD_TALLY_KEY = "disneyAdTallySeconds";
const LOG_CAP = 3000;

// chrome.storage.local get-then-set isn't atomic — learned this the hard
// way on the Hulu project (two log writes close together could silently
// overwrite each other). One shared in-memory array per key means all
// pushes land on the same object (synchronous, can't race); only the
// eventual persisted write can lag, never lose an entry.
const memoryLogs = {};
const initPromises = {};

async function getMemoryLog(key) {
  if (!memoryLogs[key]) {
    if (!initPromises[key]) {
      initPromises[key] = chrome.storage.local.get(key).then((r) => r[key] || []);
    }
    memoryLogs[key] = await initPromises[key];
  }
  return memoryLogs[key];
}

async function appendLog(key, entry) {
  const log = await getMemoryLog(key);
  log.push(entry);
  if (log.length > LOG_CAP) log.splice(0, log.length - LOG_CAP);
  await chrome.storage.local.set({ [key]: log });
}

function isDisneyInitiated(details) {
  if (details.initiator && details.initiator.includes("disneyplus.com")) return true;
  if (details.url.includes("disneyplus.com")) return true;
  return false;
}

// Listening broadly (not just *.disneyplus.com as the destination) because
// we don't know Disney+'s ad/CDN domains yet — filtering by initiator
// instead of destination lets third-party ad requests show up without
// guessing their domains first (same lesson from the YouTube/Hulu work).
chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    if (!isDisneyInitiated(details)) return;
    const entry = {
      t: new Date(details.timeStamp).toISOString(),
      type: details.type,
      url: details.url,
      initiator: details.initiator || null,
    };
    console.log(`[disney-watch] ${entry.t} type=${entry.type} url=${entry.url}`);
    appendLog(NETWORK_LOG_KEY, entry);
  },
  { urls: ["<all_urls>"] }
);

chrome.webRequest.onBeforeRedirect.addListener(
  (details) => {
    if (!isDisneyInitiated(details)) return;
    const entry = {
      t: new Date(details.timeStamp).toISOString(),
      type: "redirect",
      url: details.url,
      redirectUrl: details.redirectUrl,
      statusCode: details.statusCode,
      initiator: details.initiator || null,
    };
    console.log(`[disney-watch] REDIRECT ${entry.url} -> ${entry.redirectUrl} (${entry.statusCode})`);
    appendLog(NETWORK_LOG_KEY, entry);
  },
  { urls: ["<all_urls>"] }
);

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type !== "player-log") return;
  appendLog(PLAYER_LOG_KEY, { t: msg.t, message: msg.message });
});

// We can't reach the real playing <video> (it's inaccessible/decoy — see
// content.js), so the one lever we actually have is muting the tab itself,
// triggered by content.js watching the DOM ad markers.
chrome.runtime.onMessage.addListener((msg, sender) => {
  if (msg?.type !== "set-tab-muted") return;
  if (!sender.tab?.id) return;
  chrome.tabs.update(sender.tab.id, { muted: msg.muted }).catch(() => {});
});

// Was saving each capture (embedded state, API response bodies) as its own
// downloaded file the instant it's seen — during normal viewing this fired
// repeatedly (every asset swap in an ad pod makes a new manifest/playback
// response), flooding Downloads. Disabled: content.js's autoSave() calls
// are now a no-op here. The combined player-log (still captured normally,
// dumped via Ctrl+Shift+K) is unaffected.
chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type !== "auto-save") return;
});

// Same get-then-set race as the logs above, same fix: one cached value,
// every read/write goes through it so two "add" calls close together
// can't silently clobber each other.
let adTallySecondsCache = null;
let adTallyInitPromise = null;

async function getAdTallySeconds() {
  if (adTallySecondsCache === null) {
    if (!adTallyInitPromise) {
      adTallyInitPromise = chrome.storage.local.get(AD_TALLY_KEY).then((r) => r[AD_TALLY_KEY] || 0);
    }
    adTallySecondsCache = await adTallyInitPromise;
  }
  return adTallySecondsCache;
}

function formatTallySeconds(totalSeconds) {
  const m = Math.floor(totalSeconds / 60);
  const s = Math.floor(totalSeconds % 60);
  return `${m}m ${s}s`;
}

// content.js can't call chrome.action itself (not available to content
// scripts) — this is the one place that can set the toolbar icon's hover
// tooltip, same idea as the YouTube extension's icon hover text.
function updateToolbarTitle(seconds) {
  chrome.action.setTitle({ title: `Disney+ Ad Skip — Ads skipped: ${formatTallySeconds(seconds)}` }).catch(() => {});
}

getAdTallySeconds().then(updateToolbarTitle);

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type !== "add-ad-tally-seconds") return;
  getAdTallySeconds().then((current) => {
    adTallySecondsCache = current + msg.seconds;
    chrome.storage.local.set({ [AD_TALLY_KEY]: adTallySecondsCache });
    updateToolbarTitle(adTallySecondsCache);
  });
});

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== "dump-ad-log") return;

  const network = await getMemoryLog(NETWORK_LOG_KEY);
  const player = await getMemoryLog(PLAYER_LOG_KEY);
  const json = JSON.stringify({ network, player }, null, 2);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");

  await chrome.downloads.download({
    url: `data:application/json,${encodeURIComponent(json)}`,
    filename: `disney-ad-skip-logs/disney-watch-${stamp}.json`,
    saveAs: false,
  });
});
