// Marley browser bridge: runs Marley's steps in the owner's Chrome. They come from the side panel's call, from a call on the Marley site, or from
// the bridge server (the tabs of the "Marley" tab group). No model runs here.

import { blurSecrets, describeControl, focusInFrame, focusTakesText, isSecretField, pressNavigates, locateRef, pageHasText, pasteSecret, readFocused, readSecretSource, secretBoxes, selectFocusedContent, snapshotPage, spotlightElement, clearSpotlight, markRef, unblurSecrets, writeClipboard } from "./page.js";
import { SITE_INSTALL } from "./install-channel.js";
import { createGestures } from "./gestures.js";

// The local socket reaches a Marshal on this machine (developers). A store install (update_url) and a download from the Marley site
// (SITE_INSTALL, set by the site's packager) skip it and pair only with production.
const DEVELOPER_INSTALL = !chrome.runtime.getManifest().update_url && !SITE_INSTALL;
// The local Marshal socket (it allows evaluate) is opt-in: a developer types its URL in the popup, or Marshal writes it
// to marshal-bridge.json in the folder it loads unpacked (whoever can write that folder already has the same local
// access as typing the address). Never on a store or site install. A value stored from the popup, even empty, wins.
const DEFAULTS = { enabled: true };
const LOCAL_BRIDGE_URL = /^ws:\/\/(127\.0\.0\.1|localhost):[0-9]{2,5}\/bridge$/;
const CARRIED_BRIDGE_FILE = "marshal-bridge.json";
const GROUP_TITLE = "Marley";
const GROUP_COLOR = "purple";
const PING_MS = 20000;

let socket = null;
let pingTimer = null;
let reconnectTimer = null;
let backoffMs = 1000;
let lastError = null;
const attached = new Set();

// ---------- connection ----------

async function carriedBridgeUrl() {
  try {
    const response = await fetch(chrome.runtime.getURL(CARRIED_BRIDGE_FILE), { cache: "no-store" });
    if (!response.ok) return "";
    const { bridgeUrl } = await response.json();
    return typeof bridgeUrl === "string" ? bridgeUrl : "";
  } catch {
    return "";
  }
}

async function settings() {
  const stored = { ...DEFAULTS, ...(await chrome.storage.local.get(["enabled", "bridgeUrl"])) };
  if (!DEVELOPER_INSTALL) return { ...stored, bridgeUrl: "" };
  const bridgeUrl = typeof stored.bridgeUrl === "string" ? stored.bridgeUrl : await carriedBridgeUrl();
  return { ...stored, bridgeUrl: LOCAL_BRIDGE_URL.test(bridgeUrl) ? bridgeUrl : "" };
}

let connecting = null;

function connect() {
  connecting ??= openSocket().finally(() => {
    connecting = null;
  });
  return connecting;
}

async function openSocket() {
  const { enabled, bridgeUrl } = await settings();
  if (!enabled || !bridgeUrl) {
    disconnect();
    return;
  }
  if (socket && (socket.readyState === WebSocket.CONNECTING || socket.readyState === WebSocket.OPEN)) return;
  clearTimeout(reconnectTimer);
  let ws;
  try {
    ws = new WebSocket(bridgeUrl);
  } catch (error) {
    lastError = String(error?.message ?? error);
    scheduleReconnect();
    return;
  }
  socket = ws;
  ws.onopen = () => {
    backoffMs = 1000;
    lastError = null;
    // capabilities: the verbs this build answers, so the bridge knows at connect what it may ask (an older build lists none).
    ws.send(JSON.stringify({ type: "hello", extensionVersion: chrome.runtime.getManifest().version, userAgent: navigator.userAgent, groupTitle: GROUP_TITLE, capabilities: Object.keys(HANDLERS) }));
    clearInterval(pingTimer);
    pingTimer = setInterval(() => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify({ type: "ping" })), PING_MS);
    updateBadge();
  };
  ws.onmessage = (event) => {
    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      return;
    }
    if (message.type === "request") handleRequest(ws, message);
  };
  ws.onerror = () => {
    lastError = `cannot reach ${bridgeUrl}`;
  };
  ws.onclose = () => {
    // A drag held for the bridge is never left down when the bridge is gone.
    gestureKit.cancelAll();
    if (socket !== ws) return;
    socket = null;
    clearInterval(pingTimer);
    updateBadge();
    scheduleReconnect();
  };
}

function disconnect() {
  gestureKit.cancelAll();
  clearTimeout(reconnectTimer);
  clearInterval(pingTimer);
  if (socket) {
    const ws = socket;
    socket = null;
    ws.onclose = null;
    ws.close();
  }
  updateBadge();
}

function scheduleReconnect() {
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(connect, backoffMs);
  backoffMs = Math.min(backoffMs * 2, 30000);
}

async function updateBadge() {
  const { enabled } = await settings();
  const connected = socket?.readyState === WebSocket.OPEN || cloudState.status === "connected";
  await chrome.action.setBadgeText({ text: !enabled ? "off" : connected ? "on" : "…" });
  await chrome.action.setBadgeBackgroundColor({ color: !enabled ? "#888888" : connected ? "#7c3aed" : "#d97706" });
}

async function handleRequest(ws, { id, method, params }) {
  let reply;
  try {
    const handler = HANDLERS[method];
    if (!handler) throw codeError("unknown-method", `Unknown method ${method}`);
    reply = { type: "response", id, ok: true, result: await handler(params ?? {}) };
  } catch (error) {
    reply = { type: "response", id, ok: false, error: { code: error.code ?? "browser-error", message: String(error.message ?? error) } };
  }
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(reply));
}

function codeError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

// ---------- tab group ----------

async function marleyGroups() {
  return chrome.tabGroups.query({ title: GROUP_TITLE });
}

// A page the Marley tab opens (a window.open popup such as the Fivetran card, a target=_blank link) cannot join a tab group, so it is adopted
// instead: Marley may use it because it came from a Marley tab. Nothing else of the person's tabs is ever listed or touched.
let adoptedIds = null;

async function adopted() {
  if (!adoptedIds) {
    const { adopted: stored } = await chrome.storage.session.get("adopted");
    adoptedIds = new Set(Array.isArray(stored) ? stored.filter((id) => Number.isInteger(id)) : []);
  }
  return adoptedIds;
}

async function adopt(tabId) {
  const ids = await adopted();
  ids.add(tabId);
  await chrome.storage.session.set({ adopted: [...ids].slice(-100) });
}

async function isMarleyTab(tab) {
  if (!tab) return false;
  if ((await adopted()).has(tab.id)) return true;
  if (tab.groupId === chrome.tabGroups.TAB_GROUP_ID_NONE) return false;
  try {
    return (await chrome.tabGroups.get(tab.groupId)).title === GROUP_TITLE;
  } catch {
    return false;
  }
}

// A window.open popup has no openerTabId in Chrome (found in the end-to-end test), so the navigation that created it names its source instead.
chrome.webNavigation.onCreatedNavigationTarget.addListener(async (details) => {
  const source = await chrome.tabs.get(details.sourceTabId).catch(() => null);
  if (source && (await isMarleyTab(source))) await adopt(details.tabId);
  if (source) await rememberSiteOpened(source, details.tabId);
});

chrome.tabs.onCreated.addListener(async (tab) => {
  if (typeof tab.openerTabId !== "number") return;
  const opener = await chrome.tabs.get(tab.openerTabId).catch(() => null);
  if (opener && (await isMarleyTab(opener))) await adopt(tab.id);
  if (opener) await rememberSiteOpened(opener, tab.id);
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  const ids = await adopted();
  if (ids.delete(tabId)) await chrome.storage.session.set({ adopted: [...ids] });
});

async function marleyTab(tabId) {
  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    throw codeError("tab-not-found", `Tab ${tabId} does not exist`);
  }
  if (!(await isMarleyTab(tab))) throw codeError("tab-not-in-group", `Tab ${tabId} is not in the ${GROUP_TITLE} tab group`);
  return tab;
}

function describeTab(tab) {
  return { tabId: tab.id, url: tab.url ?? tab.pendingUrl ?? "", title: tab.title ?? "", active: tab.active, loading: tab.status === "loading", windowId: tab.windowId };
}

async function addToGroup(tabId) {
  const [group] = await marleyGroups();
  if (group) {
    await chrome.tabs.group({ tabIds: [tabId], groupId: group.id });
    return;
  }
  const groupId = await chrome.tabs.group({ tabIds: [tabId] });
  await chrome.tabGroups.update(groupId, { title: GROUP_TITLE, color: GROUP_COLOR, collapsed: false });
}

async function targetWindowId() {
  const [group] = await marleyGroups();
  if (group) return group.windowId;
  try {
    const window = await chrome.windows.getLastFocused({ windowTypes: ["normal"] });
    return window.id;
  } catch {
    return undefined;
  }
}

function waitForLoad(tabId, timeoutMs) {
  return new Promise((resolve) => {
    let sawLoading = false;
    const finish = (timedOut) => {
      clearTimeout(timer);
      clearTimeout(settle);
      chrome.tabs.onUpdated.removeListener(listener);
      resolve({ timedOut });
    };
    const listener = (updatedId, change) => {
      if (updatedId !== tabId) return;
      if (change.status === "loading") sawLoading = true;
      if (change.status === "complete" && sawLoading) finish(false);
    };
    chrome.tabs.onUpdated.addListener(listener);
    const timer = setTimeout(() => finish(true), timeoutMs);
    const settle = setTimeout(async () => {
      if (sawLoading) return;
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (!tab || tab.status === "complete") finish(false);
    }, 1500);
  });
}

// ---------- debugger ----------

chrome.debugger.onDetach.addListener((source) => attached.delete(source.tabId));
chrome.tabs.onRemoved.addListener((tabId) => attached.delete(tabId));

async function ensureDebugger(tabId) {
  if (attached.has(tabId)) return;
  try {
    await chrome.debugger.attach({ tabId }, "1.3");
  } catch (error) {
    if (!String(error?.message).includes("already attached")) {
      throw codeError("debugger-refused", `Cannot control this tab: ${error?.message ?? error}`);
    }
  }
  attached.add(tabId);
  // A background tab is hidden and renders no frames, so mouse input waits 5 s or hangs.
  // Focus emulation plus an active lifecycle lets Marley work in a tab the user is not looking at.
  await chrome.debugger.sendCommand({ tabId }, "Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => {});
  await chrome.debugger.sendCommand({ tabId }, "Page.setWebLifecycleState", { state: "active" }).catch(() => {});
}

async function cdp(tabId, method, params = {}) {
  await ensureDebugger(tabId);
  try {
    return await chrome.debugger.sendCommand({ tabId }, method, params);
  } catch (error) {
    if (String(error?.message).includes("not attached")) {
      attached.delete(tabId);
      await ensureDebugger(tabId);
      return chrome.debugger.sendCommand({ tabId }, method, params);
    }
    throw error;
  }
}

async function inPage(tabId, fn, ...args) {
  const expression = `(${fn.toString()})(...${JSON.stringify(args)})`;
  const result = await cdp(tabId, "Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, userGesture: true });
  if (result.exceptionDetails) {
    const message = result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? "page error";
    const stale = /stale-ref: (.*)/.exec(message);
    if (stale) throw codeError("stale-ref", stale[1].split("\n")[0]);
    throw codeError("page-error", message.split("\n")[0]);
  }
  return result.result?.value;
}

const MODIFIER_BITS = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };
const KEYS = {
  Enter: { code: "Enter", keyCode: 13, text: "\r" },
  Tab: { code: "Tab", keyCode: 9 },
  Escape: { code: "Escape", keyCode: 27 },
  Backspace: { code: "Backspace", keyCode: 8 },
  Delete: { code: "Delete", keyCode: 46 },
  ArrowLeft: { code: "ArrowLeft", keyCode: 37 },
  ArrowUp: { code: "ArrowUp", keyCode: 38 },
  ArrowRight: { code: "ArrowRight", keyCode: 39 },
  ArrowDown: { code: "ArrowDown", keyCode: 40 },
  Home: { code: "Home", keyCode: 36 },
  End: { code: "End", keyCode: 35 },
  PageUp: { code: "PageUp", keyCode: 33 },
  PageDown: { code: "PageDown", keyCode: 34 },
  Space: { key: " ", code: "Space", keyCode: 32, text: " " },
};

async function pressKey(tabId, key, modifiers = []) {
  let spec = KEYS[key];
  if (!spec) {
    if ([...key].length !== 1) throw codeError("invalid-request", `Unknown key ${key}`);
    const upper = key.toUpperCase();
    const code = /[a-z]/i.test(key) ? `Key${upper}` : /[0-9]/.test(key) ? `Digit${key}` : undefined;
    spec = { code, keyCode: upper.charCodeAt(0), text: key };
  }
  const bits = modifiers.reduce((sum, name) => sum | (MODIFIER_BITS[name] ?? 0), 0);
  const withText = spec.text && !(bits & (MODIFIER_BITS.Control | MODIFIER_BITS.Meta));
  const base = { key: spec.key ?? key, code: spec.code, windowsVirtualKeyCode: spec.keyCode, nativeVirtualKeyCode: spec.keyCode, modifiers: bits };
  await cdp(tabId, "Input.dispatchKeyEvent", { ...base, type: withText ? "keyDown" : "rawKeyDown", ...(withText ? { text: spec.text, unmodifiedText: spec.text } : {}) });
  await cdp(tabId, "Input.dispatchKeyEvent", { ...base, type: "keyUp" });
}

async function clickAt(tabId, x, y, clickCount = 1) {
  await cdp(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  await cdp(tabId, "Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount });
  await cdp(tabId, "Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------- held secret ----------
// A key the owner asked Marley to move (from a vendor page into a connector form) is read inside this extension and held here for ten minutes:
// in this worker's memory and chrome.storage.session (memory only, never on disk, not reachable from pages). Nothing returns it: copy answers
// with its length, paste with "pasted", and every answer is scrubbed of the held value before it leaves (scrub).
const SECRET_TTL_MS = 10 * 60 * 1000;
let heldSecret = null;

async function held() {
  if (!heldSecret) {
    const { secret } = await chrome.storage.session.get("secret");
    if (secret && typeof secret.value === "string") heldSecret = secret;
  }
  if (heldSecret && Date.now() > heldSecret.expiresAt) {
    heldSecret = null;
    await chrome.storage.session.remove("secret");
  }
  return heldSecret;
}

async function holdSecret(value) {
  heldSecret = { value, expiresAt: Date.now() + SECRET_TTL_MS };
  await chrome.storage.session.set({ secret: heldSecret });
}

/** Every string of an answer with the held value replaced (screenshot pixels are handled by blurSecrets and by refusing a picture while a key is held). */
async function scrub(result) {
  const secret = await held();
  if (!secret) return result;
  const replace = (value) => {
    if (typeof value === "string") return value.includes(secret.value) ? value.split(secret.value).join("(hidden secret)") : value;
    if (Array.isArray(value)) return value.map(replace);
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, key === "data" ? entry : replace(entry)]));
    return value;
  };
  return replace(result);
}

// ---------- handlers ----------

const HANDLERS = {
  async "tabs.list"() {
    const groups = await marleyGroups();
    const ids = new Set(groups.map((group) => group.id));
    const open = new Set(await adopted());
    const windows = new Map((await chrome.windows.getAll()).map((window) => [window.id, window.type]));
    const tabs = (await chrome.tabs.query({})).filter((tab) => ids.has(tab.groupId) || open.has(tab.id));
    return { group: GROUP_TITLE, tabs: tabs.map((tab) => ({ ...describeTab(tab), windowType: windows.get(tab.windowId) ?? "normal", ...(open.has(tab.id) ? { openedByMarleyTab: true } : {}) })) };
  },

  async "tabs.open"({ url, active = false }) {
    const windowId = await targetWindowId();
    let tab;
    if (windowId === undefined) {
      const window = await chrome.windows.create({ url, focused: active });
      tab = window.tabs[0];
    } else {
      tab = await chrome.tabs.create({ url, active, windowId });
    }
    await addToGroup(tab.id);
    const load = await waitForLoad(tab.id, 45000);
    return { ...describeTab(await chrome.tabs.get(tab.id)), loadTimedOut: load.timedOut };
  },

  async "tabs.navigate"({ tabId, url }) {
    await marleyTab(tabId);
    const loaded = waitForLoad(tabId, 45000);
    if (url === "back") await chrome.tabs.goBack(tabId);
    else if (url === "forward") await chrome.tabs.goForward(tabId);
    else if (url === "reload") await chrome.tabs.reload(tabId);
    else await chrome.tabs.update(tabId, { url });
    const load = await loaded;
    return { ...describeTab(await chrome.tabs.get(tabId)), loadTimedOut: load.timedOut };
  },

  async "tabs.focus"({ tabId }) {
    const tab = await marleyTab(tabId);
    await chrome.tabs.update(tabId, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
    return describeTab(await chrome.tabs.get(tabId));
  },

  async "tabs.close"({ tabId }) {
    await marleyTab(tabId);
    await chrome.tabs.remove(tabId);
    return { closed: true, tabId };
  },

  async snapshot({ tabId, maxText = 6000, maxElements = 200, gestures = false }) {
    await marleyTab(tabId);
    const page = await snapshotTab(tabId, maxText, maxElements);
    // gestures: what each element listens for, slider ranges, and the elements with no role the page answers to (gestures.js).
    return { tabId, ...(gestures === true ? await gestureKit.withGestures(tabId, page, maxElements) : page) };
  },

  async screenshot({ tabId }) {
    await marleyTab(tabId);
    const metrics = await cdp(tabId, "Page.getLayoutMetrics");
    // A background tab draws no frames of its own; the capture waited 3-27 s for one in Chrome for Testing.
    const shot = await gestureKit.whileDrawing(tabId, () => cdp(tabId, "Page.captureScreenshot", { format: "png" }));
    const viewport = metrics.cssVisualViewport ?? metrics.visualViewport;
    return { tabId, data: shot.data, width: Math.round(viewport.clientWidth), height: Math.round(viewport.clientHeight) };
  },

  async click({ tabId, ref, x, y, clickCount = 1 }) {
    await marleyTab(tabId);
    let point = { x, y };
    if (ref) point = await inPage(tabId, locateRef, ref);
    else if (typeof x !== "number" || typeof y !== "number") throw codeError("invalid-request", "click needs ref or x and y");
    await clickAt(tabId, point.x, point.y, clickCount);
    await sleep(150);
    const tab = await chrome.tabs.get(tabId);
    return { clicked: true, x: Math.round(point.x), y: Math.round(point.y), covered: point.covered ?? false, coveredBy: point.coveredBy, url: tab.url, loading: tab.status === "loading" };
  },

  async type({ tabId, ref, text, clear = false, submit = false }) {
    await marleyTab(tabId);
    if (ref) {
      const point = await inPage(tabId, locateRef, ref);
      await clickAt(tabId, point.x, point.y, 1);
    }
    if (clear) {
      await inPage(tabId, selectFocusedContent);
      if (!text) await pressKey(tabId, "Backspace");
    }
    if (text) await cdp(tabId, "Input.insertText", { text });
    if (submit) await pressKey(tabId, "Enter");
    await sleep(100);
    return { typed: true, ...(await inPage(tabId, readFocused).catch(() => ({}))) };
  },

  async key({ tabId, key, modifiers = [] }) {
    await marleyTab(tabId);
    await pressKey(tabId, key, modifiers);
    return { pressed: key };
  },

  async scroll({ tabId, ref, dx = 0, dy = 0 }) {
    await marleyTab(tabId);
    if (ref) {
      await inPage(tabId, locateRef, ref);
    } else {
      const metrics = await cdp(tabId, "Page.getLayoutMetrics");
      const viewport = metrics.cssVisualViewport ?? metrics.visualViewport;
      await cdp(tabId, "Input.dispatchMouseEvent", { type: "mouseWheel", x: viewport.clientWidth / 2, y: viewport.clientHeight / 2, deltaX: dx, deltaY: dy });
      await sleep(250);
    }
    return { scrolled: true, ...(await inPage(tabId, () => ({ x: Math.round(scrollX), y: Math.round(scrollY), height: document.documentElement?.scrollHeight ?? document.body?.scrollHeight ?? 0 }))) };
  },

  async wait({ tabId, text, ms, timeoutMs = 15000 }) {
    await marleyTab(tabId);
    if (ms) await sleep(ms);
    if (!text) return { waited: ms ?? 0 };
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (await inPage(tabId, pageHasText, text).catch(() => false)) return { found: true };
      if (Date.now() > deadline) return { found: false };
      await sleep(300);
    }
  },


  async "secret.copy"({ tabId, ref, toClipboard = false }) {
    await marleyTab(tabId);
    if (typeof ref !== "string" || !/^e[0-9]{1,5}$/.test(ref)) throw codeError("invalid-request", "secret.copy needs the ref of the element that shows the key");
    const read = await inPage(tabId, readSecretSource, ref);
    if (read.error === "secret-field") throw codeError("secret-field", "That is a password or code field of the owner. Marley does not copy those.");
    if (read.error) throw codeError("not-a-key", `That element does not hold one key (it holds ${read.chars ?? 0} characters, or several words). Take a snapshot and pick the element that shows only the key.`);
    await holdSecret(read.value);
    const clipboard = toClipboard === true ? await inPage(tabId, writeClipboard, read.value).catch(() => false) : false;
    return { copied: true, chars: read.value.length, clipboard: Boolean(clipboard), heldForSeconds: SECRET_TTL_MS / 1000 };
  },

  async "secret.paste"({ tabId, ref }) {
    await marleyTab(tabId);
    const secret = await held();
    if (!secret) throw codeError("no-secret", "No key is held (none was copied, or the ten minutes ran out). Copy it again from the page that shows it.");
    if (typeof ref !== "string" || !/^e[0-9]{1,5}$/.test(ref)) throw codeError("invalid-request", "secret.paste needs the ref of the field");
    const tab = await chrome.tabs.get(tabId);
    if (!/^https:\/\//.test(tab.url ?? "")) throw codeError("insecure-page", "A key is pasted only into a page on https.");
    const done = await inPage(tabId, pasteSecret, ref, secret.value);
    if (done.error) throw codeError(done.error, done.error === "covered" ? `Something covers that field (${done.coveredBy}); take a new snapshot.` : "That element is not a text field Marley can paste into.");
    return { pasted: true, chars: done.chars };
  },

  // Marley's live highlight (non-destructive ring + callout). Over the relay it works on a tab of the Marley group, or, with the Co-Pilot side panel
  // open, on the person's current tab. It never clicks and never edits the page.
  async "marley.spotlight"(params) {
    return spotlightInTab(await highlightTargetTabId(params.tabId), cleanSpotlightSpec(params));
  },
  async highlight(params) {
    return spotlightInTab(await highlightTargetTabId(params.tabId), cleanSpotlightSpec(params));
  },
  async "marley.clear_highlight"(params) {
    return clearSpotlightInTab(await highlightTargetTabId(params.tabId));
  },
  async clear_highlight(params) {
    return clearSpotlightInTab(await highlightTargetTabId(params.tabId));
  },

  // store:strip-start (evaluate runs any page script; only the local Marshal socket of a developer install offers it)
  async evaluate({ tabId, expression }) {
    await marleyTab(tabId);
    const result = await cdp(tabId, "Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, userGesture: true });
    if (result.exceptionDetails) {
      throw codeError("page-error", (result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? "page error").split("\n")[0]);
    }
    return { value: result.result?.value ?? null, type: result.result?.type };
  },
  // store:strip-end
};

// Mouse gestures (gestures.js): the local bridge's verbs, and the same functions behind the hands' own gestures (LOOP_ACTS).
// CLOUD_METHODS below does not list the verbs.
const gestureKit = createGestures({ cdp, marleyTab, inPage, locateRef, isSecretField, pressKey, sleep, codeError });
Object.assign(HANDLERS, gestureKit.handlers);

// ---------- Marley cloud (pairing from the Marley site, then one WebSocket to Marley's browser relay) ----------
// The site hands over a pairing token and the relay's address once (chrome.runtime.sendMessage from one of PAIR_ORIGINS, which the
// manifest's externally_connectable also limits). The extension keeps one WebSocket open to that relay; Marley's steps arrive on it and
// the answers go back on it. Evaluate is never run on this path. The relay sits behind a load balancer that ends a connection after
// about two minutes, so the socket reconnects right away when that happens.

// Staging, the local web app and a dev machine pair only a developer (unpacked) install; a store install pairs with production alone.
// The developer list is the manifest's own (externally_connectable), so a site is named in one place.
const SITE_ORIGINS = (chrome.runtime.getManifest().externally_connectable?.matches ?? []).map((match) => webAddress(match.split("/*").join("/"))?.origin).filter(Boolean);
const PAIR_ORIGINS = DEVELOPER_INSTALL ? SITE_ORIGINS : ["https://app.marleyagent.com"];
const MAX_SHOT_CHARS = 5_000_000;
const CLOUD_METHODS = new Set(["tabs.list", "tabs.open", "tabs.navigate", "tabs.focus", "tabs.close", "snapshot", "screenshot", "click", "type", "paste", "key", "scroll", "wait", "secret.copy", "secret.paste", "marley.spotlight", "highlight", "marley.clear_highlight", "clear_highlight"]);
const PAIRING_TOKEN = /^mbp1\.[A-Za-z0-9_-]{1,700}\.[A-Za-z0-9_-]{43}$/;
let relay = null;
let relayConnecting = false;
let relayBackoff = 1000;
let cloudState = { status: "unpaired", error: null, lastSeenAt: null };

/** The relay must be on the pairing site's own host (wss), or, for the local web app, a loopback ws address. */
function relayAllowed(origin, relayUrl) {
  try {
    const url = new URL(relayUrl);
    if (url.pathname !== "/browser-relay" || url.search || url.hash || url.username || url.password) return false;
    if (origin === "http://localhost:3107") return url.protocol === "ws:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1");
    return url.protocol === "wss:" && url.host === new URL(origin).host;
  } catch {
    return false;
  }
}

/** The side panel's "Marley's address" (sidepanel.js KEYS.origin). */
const PANEL_ORIGIN_KEY = "copilotOrigin";
const loopback = (origin) => {
  try {
    const host = new URL(origin).hostname;
    return host === "localhost" || host === "127.0.0.1";
  } catch {
    return false;
  }
};
/**
 * A panel still on a loopback address (the developer default) while this Chrome is paired with a real Marley site moves to that site, once at start:
 * an install paired before pairing set the panel's address keeps working without a new pairing.
 */
async function panelFollowsPairing() {
  const stored = await chrome.storage.local.get(PANEL_ORIGIN_KEY);
  const cloud = await cloudSettings();
  const now = stored[PANEL_ORIGIN_KEY];
  if (cloud && !loopback(cloud.origin) && (!now || loopback(now))) await chrome.storage.local.set({ [PANEL_ORIGIN_KEY]: cloud.origin });
}
void panelFollowsPairing().catch(() => {});

async function cloudSettings() {
  const { cloud } = await chrome.storage.local.get("cloud");
  return cloud && PAIR_ORIGINS.includes(cloud.origin) && PAIRING_TOKEN.test(cloud.token) && relayAllowed(cloud.origin, cloud.relayUrl) ? cloud : null;
}

const SECRET_REFUSAL = "This is a password or code field. Ask the owner to type it themselves.";

// `type` on the cloud path: the target is checked, then clicked, then the element that HAS focus is checked again before any text goes in
// (a label, an overlay or a field that turns into a password field on focus would otherwise receive it). Best effort, not a guarantee.
/** Puts focus in the field of `ref` as a person's click would, never in a password or code field. */
async function focusWritableField(tabId, ref) {
  if (!ref || (await inPage(tabId, isSecretField, ref))) throw codeError("secret-field", SECRET_REFUSAL);
  const point = await inPage(tabId, locateRef, ref);
  // Writing goes where focus lands: never into a field something covers, or into a frame whose field cannot be checked.
  if (point.covered) throw codeError("covered", `Something covers that field (${point.coveredBy ?? "another element"}); take a new snapshot.`);
  await clickAt(tabId, point.x, point.y, 1);
  await sleep(50);
  if (await inPage(tabId, isSecretField, null)) throw codeError("secret-field", SECRET_REFUSAL);
  if (await inPage(tabId, focusInFrame)) throw codeError("framed-field", "That field is inside an embedded frame Marley cannot check: ask the owner to fill it in themselves.");
}

async function cloudType({ tabId, ref, text, clear = false, submit = false }) {
  await marleyTab(tabId);
  await focusWritableField(tabId, ref);
  if (clear) {
    await inPage(tabId, selectFocusedContent);
    if (!text) await pressKey(tabId, "Backspace");
  }
  if (text) await cdp(tabId, "Input.insertText", { text });
  if (submit) await pressKey(tabId, "Enter");
  await sleep(100);
  return { typed: true, ...(await inPage(tabId, readFocused).catch(() => ({}))) };
}

/**
 * The owner's clipboard goes into the field as their own Cmd+V (Ctrl+V) would put it: Chrome's paste command, so a chat box's editor (WhatsApp,
 * Slack, Gmail) takes it as a real paste, with what Marley copied on the site or what the owner copied themselves.
 */
async function cloudPaste({ tabId, ref, submit = false }) {
  await marleyTab(tabId);
  await focusWritableField(tabId, ref);
  const before = await inPage(tabId, readFocused).catch(() => ({}));
  const mac = (await chrome.runtime.getPlatformInfo()).os === "mac";
  const v = { key: "v", code: "KeyV", windowsVirtualKeyCode: 86, nativeVirtualKeyCode: 86, modifiers: mac ? MODIFIER_BITS.Meta : MODIFIER_BITS.Control };
  await cdp(tabId, "Input.dispatchKeyEvent", { ...v, type: "rawKeyDown", commands: ["paste"] });
  await cdp(tabId, "Input.dispatchKeyEvent", { ...v, type: "keyUp" });
  await sleep(150);
  const after = await inPage(tabId, readFocused).catch(() => ({}));
  if (after.value === before.value) throw codeError("nothing-pasted", "Nothing went in: the clipboard is empty, or this field does not take a paste. Type it with browser_type if you know the text.");
  if (submit) await pressKey(tabId, "Enter");
  await sleep(100);
  return { pasted: true, ...after };
}

// A screenshot the web app can carry (its result limit is 6 MiB): PNG, else JPEG, else a plain refusal instead of an unknown outcome.
async function cloudScreenshot(params) {
  // A picture can show a key the page displays or a form it was pasted into: none while one is held, and words that look like a key are blurred.
  if (await held()) throw codeError("secret-held", "A key is being moved right now; no pictures until it is pasted or ten minutes passed. Use a snapshot.");
  await marleyTab(params.tabId);
  const found = await inPage(params.tabId, secretBoxes).catch(() => ({ boxes: [{ x: 0, y: 0, w: 1, h: 1 }] }));
  const needsBlur = Boolean(found?.boxes?.length);
  if (needsBlur) await inPage(params.tabId, blurSecrets).catch(() => {});
  try {
    return await cloudScreenshotBlurred(params);
  } finally {
    if (needsBlur) await inPage(params.tabId, unblurSecrets).catch(() => {});
  }
}

async function cloudScreenshotBlurred(params) {
  const png = await HANDLERS.screenshot(params);
  if (png.data.length <= MAX_SHOT_CHARS) return { ...png, format: "png" };
  for (const quality of [70, 45]) {
    const jpeg = await cdp(params.tabId, "Page.captureScreenshot", { format: "jpeg", quality });
    if (jpeg.data.length <= MAX_SHOT_CHARS) return { ...png, data: jpeg.data, format: "jpeg" };
  }
  throw codeError("screenshot-too-large", "The page is too large to capture; take a snapshot instead.");
}

async function runCloudCommand(cloud, command) {
  let body;
  try {
    if (await readOnlyOn()) throw codeError("read-only", "The owner is using a read-only panel. Remote commands are disabled.");
    // The owner may have switched Marley off, or unpaired, while this step was on its way: it is refused, never run.
    const [{ enabled }, current] = await Promise.all([settings(), cloudSettings()]);
    if (!enabled || current?.token !== cloud.token) throw codeError("browser-off", "The owner switched off Marley's use of this browser.");
    if (!CLOUD_METHODS.has(command.method)) throw codeError("unknown-method", `Marley cannot run ${command.method} here`);
    // Marley never types a secret: the owner signs in and enters codes themselves (the prompt hands the tab to them).
    const params = { ...(command.params ?? {}) };
    // The gesture rows of a snapshot are for the local bridge; the cloud path keeps its snapshot as it was.
    if (command.method === "snapshot") delete params.gestures;
    const result = command.method === "type" ? await cloudType(params) : command.method === "paste" ? await cloudPaste(params) : command.method === "screenshot" ? await cloudScreenshot(params) : null;
    if (command.method === "key" && [...String(params.key ?? "")].length === 1 && ((await inPage(params.tabId, isSecretField, null)) || (await inPage(params.tabId, focusInFrame)))) throw codeError("secret-field", SECRET_REFUSAL);
    body = { type: "result", id: command.id, ok: true, result: await scrub(result ?? (await HANDLERS[command.method](params))) };
  } catch (error) {
    body = { type: "result", id: command.id, ok: false, error: { code: error.code ?? "browser-error", message: String(error.message ?? error) } };
  }
  if (relay?.readyState === WebSocket.OPEN) relay.send(JSON.stringify(body));
}

function relayClosed(status, error) {
  relay = null;
  cloudState = { status, error, lastSeenAt: cloudState.lastSeenAt };
  updateBadge();
}

async function cloudConnect() {
  if (relayConnecting || relay) return;
  const { enabled } = await settings();
  const cloud = await cloudSettings();
  if (!enabled || !cloud) {
    cloudState = { status: cloud ? "off" : "unpaired", error: cloudState.error, lastSeenAt: cloudState.lastSeenAt };
    updateBadge();
    return;
  }
  relayConnecting = true;
  let ws;
  try {
    ws = new WebSocket(cloud.relayUrl);
  } catch (error) {
    relayConnecting = false;
    relayClosed("waiting", String(error?.message ?? error));
    return;
  }
  relay = ws;
  ws.onopen = () => {
    relayConnecting = false;
    ws.send(JSON.stringify({ type: "hello", token: cloud.token, version: chrome.runtime.getManifest().version }));
  };
  ws.onmessage = (event) => {
    let message;
    try { message = JSON.parse(event.data); } catch { return; }
    cloudState = { ...cloudState, lastSeenAt: Date.now() };
    if (message.type === "ready") {
      relayBackoff = 1000;
      cloudState = { status: "connected", error: null, lastSeenAt: Date.now() };
      updateBadge();
    } else if (message.type === "step" && typeof message.id === "string") {
      runCloudCommand(cloud, message);
    }
  };
  ws.onclose = async (event) => {
    relayConnecting = false;
    if (relay !== ws) return;
    // 4401 / 4403: the relay no longer takes this pairing (another person owns the brand now, or a broken token); 4409: paired elsewhere.
    if (event.code === 4401 || event.code === 4403 || event.code === 4409) {
      await chrome.storage.local.remove("cloud");
      relayClosed("unpaired", event.code === 4409 ? "Marley was paired with another Chrome. Pair again from the Marley site to use this one." : "Marley no longer accepts this pairing. Pair again from the Marley site.");
      return;
    }
    relayClosed("waiting", event.code === 1000 || event.code === 1001 || event.code === 1006 ? null : `closed (${event.code})`);
    // The load balancer ends every connection after a while: a connection that reached ready reset the backoff, so it is back in a second.
    const delay = relayBackoff;
    relayBackoff = Math.min(relayBackoff * 2, 30000);
    setTimeout(cloudConnect, delay);
  };
  ws.onerror = () => {};
}

function cloudDisconnect() {
  const ws = relay;
  relay = null;
  relayConnecting = false;
  if (ws) ws.close(1000, "switched off");
}

// Chrome keeps the service worker alive while the socket carries traffic; a ping every 20 s is that traffic.
setInterval(() => { if (relay?.readyState === WebSocket.OPEN) relay.send(JSON.stringify({ type: "ping" })); }, 20000);

chrome.runtime.onMessageExternal.addListener((message, sender, sendResponse) => {
  const origin = sender.origin ?? (sender.url ? new URL(sender.url).origin : "");
  if (!PAIR_ORIGINS.includes(origin)) return false;
  (async () => {
    if (message?.type === "marley-ping") {
      const cloud = await cloudSettings();
      // hands: false while the owner has Look only on, so the site's call never offers to move into a panel that only looks.
      sendResponse({ installed: true, hands: !(await readOnlyOn()), copilot: { sidePanel: true, open: copilotOpen() }, version: chrome.runtime.getManifest().version, paired: cloud?.origin === origin ? { brandName: cloud.brandName, status: cloudState.status } : null });
    } else if (message?.type === "marley-pair" && PAIRING_TOKEN.test(message.token ?? "") && relayAllowed(origin, message.relayUrl ?? "")) {
      // The storage change below closes any old socket and connects with the new pairing (chrome.storage.onChanged).
      // The side panel talks to the site it was paired from: pairing on staging left the panel on http://localhost:3107 (Omer, 2026-12-16).
      await chrome.storage.local.set({ cloud: { origin, token: message.token, relayUrl: message.relayUrl, brandName: String(message.brandName ?? "").slice(0, 120), pairedAt: Date.now() }, enabled: true, [PANEL_ORIGIN_KEY]: origin });
      sendResponse({ ok: true });
    } else if (message?.type === "marley-unpair") {
      const cloud = await cloudSettings();
      if (cloud?.origin === origin) { cloudDisconnect(); await chrome.storage.local.remove("cloud"); }
      sendResponse({ ok: true });
    } else if (message?.type === "marley-browser") {
      // A call on the Marley site carries on in a window that site opened (a connect window, an approval page). A press there is checked as the side
      // panel's are: on that site's own server, against the call's last lines, which the site sends. ownerOk: the site's own word that the owner said
      // yes to Marley doing this sign-in for them (the set-up page shows that yes on the source's card and takes it back on their tap; never an argument
      // of a tool call). It counts only in a window this very tab opened (okFromSite).
      const siteAsk = typeof message.ask?.purpose === "string" ? { origin, purpose: wholePurpose(message.ask.purpose) } : null;
      sendResponse(await runHands({ ...siteScope(sender), ask: siteAsk, ...(message.ownerOk === true && Number.isInteger(sender.tab?.id) ? { siteOk: sender.tab.id } : {}) }, String(message.method ?? ""), message.params));
    } else if (message?.type === "marley-press") {
      sendResponse(await pressOnSite(sender, message));
    } else if (message?.type === "marley-release") {
      sendResponse(await releaseSite(sender));
    } else if (message?.type === "marley-handoff") {
      sendResponse(await takeHandoffFromSite(message, sender));
    } else if (message?.type === "marley-spotlight" || message?.type === "marley-clear-spotlight") {
      // The Today page (a Marley page) asks for a highlight on the page the person is working on, not on its own tab.
      if (await readOnlyOn()) {
        sendResponse({ ok: false, error: { code: "read-only", message: "This session is read-only: nothing is drawn on the page." } });
        return;
      }
      if (!copilotOpen()) {
        sendResponse({ ok: false, error: { code: "copilot-closed", message: "Open the Marley Side Panel to let Marley highlight your page." } });
        return;
      }
      try {
        const tabId = await copilotPageTabId(sender.tab?.id);
        sendResponse({ ok: true, ...(message.type === "marley-spotlight" ? await spotlightInTab(tabId, cleanSpotlightSpec(message)) : await clearSpotlightInTab(tabId)) });
      } catch (error) {
        sendResponse({ ok: false, error: { code: error.code ?? "browser-error", message: String(error.message ?? error) } });
      }
    } else {
      sendResponse({ ok: false });
    }
  })();
  return true;
});

// ---------- Co-Pilot side panel ----------
// The side panel (sidepanel.html) is Marley's place in the owner's Chrome: a call beside whatever tab is in front. It sends a picture of that tab
// every second while a call is up, and Marley works the browser through the hands below.

const SPOTLIGHT_TONES = new Set(["accent", "warning", "danger"]);
const EXTENSION_PAGES = chrome.runtime.getURL("");
const copilotPorts = new Set();
let lastPageTabId = null;

const copilotOpen = () => copilotPorts.size > 0;

// The toolbar button opens the side panel itself.
chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true }).catch(() => {});

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "marley-sidepanel" || port.sender?.id !== chrome.runtime.id) return;
  copilotPorts.add(port);
  port.onDisconnect.addListener(() => copilotPorts.delete(port));
});

function cleanSpotlightSpec(raw) {
  const text = (value, max) => (typeof value === "string" ? value.slice(0, max) : "");
  return {
    selectorHint: text(raw?.selectorHint, 200),
    textMatch: text(raw?.textMatch, 160),
    label: text(raw?.label, 80),
    tone: SPOTLIGHT_TONES.has(raw?.tone) ? raw.tone : "accent",
    message: text(raw?.message, 140),
  };
}

function describeActive(tab) {
  return { tabId: tab.id, windowId: tab.windowId, url: tab.url ?? tab.pendingUrl ?? "", title: tab.title ?? "" };
}

async function activeTabOf(windowId) {
  const [tab] = Number.isInteger(windowId) ? await chrome.tabs.query({ active: true, windowId }) : await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab) throw codeError("no-active-tab", "There is no active tab.");
  return tab;
}

// The tab Marley points at: the last page the person looked at that is not Marley's own web app.
function rememberPageTab(tab) {
  if (!tab?.active || typeof tab.id !== "number") return;
  try {
    const url = new URL(tab.url ?? "");
    if ((url.protocol === "https:" || url.protocol === "http:") && !PAIR_ORIGINS.includes(url.origin)) lastPageTabId = tab.id;
  } catch {
    // no readable URL (a new tab still loading): keep the previous page tab
  }
}

async function copilotPageTabId(senderTabId) {
  if (Number.isInteger(lastPageTabId) && lastPageTabId !== senderTabId) {
    const tab = await chrome.tabs.get(lastPageTabId).catch(() => null);
    if (tab) return tab.id;
  }
  const tabs = (await chrome.tabs.query({ active: true })).filter((tab) => tab.id !== senderTabId);
  if (!tabs.length) throw codeError("no-active-tab", "There is no other page to highlight.");
  return tabs[0].id;
}

async function highlightTargetTabId(tabId) {
  if (Number.isInteger(tabId)) {
    await marleyTab(tabId);
    return tabId;
  }
  if (!copilotOpen()) throw codeError("copilot-closed", "Open the Marley Side Panel to let Marley highlight your current tab.");
  return (await activeTabOf()).id;
}

async function runInTab(tabId, fn, ...args) {
  try {
    const [injection] = await chrome.scripting.executeScript({ target: { tabId }, func: fn, args });
    return injection?.result;
  } catch (error) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (await isMarleyTab(tab)) return inPage(tabId, fn, ...args);
    throw codeError("no-page-access", `Marley cannot draw on this page yet. Allow access to this site. (${error?.message ?? error})`);
  }
}

const spotlightInTab = (tabId, spec) => runInTab(tabId, spotlightElement, spec);
const clearSpotlightInTab = (tabId) => runInTab(tabId, clearSpotlight);

async function captureActiveTab(windowId) {
  if (await held()) throw codeError("secret-held", "A key is being moved right now; no pictures until it is pasted or ten minutes passed.");
  const tab = await activeTabOf(windowId);
  // Read-only: only a picture of the pinned page, and only while it is the tab in front and unchanged.
  if (await readOnlyOn()) {
    const pinned = await pinnedTab();
    if (pinned.id !== tab.id) throw codeError("not-pinned", "The tab in front is not the pinned one: no picture.");
  }
  const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "jpeg", quality: 65 });
  return { mimeType: "image/jpeg", data: dataUrl.slice(dataUrl.indexOf(",") + 1), ...describeActive(tab) };
}

// ---------- Marley's hands ----------
// What Marley does in the owner's browser while they talk: read a tab, press, write, move between tabs. Two callers share it: the side panel's call
// (the tab in front of the owner) and a call on the Marley site (the windows that site opened, such as a connect window). Every step is one the
// model on the call asked for; the owner hears what he does and sees it listed in the panel.

const LOOK_TEXT = 3500;
const LOOK_CONTROLS = 90;
const HANDOFF_KEEP_MS = 10 * 60 * 1000;

const clipped = (value, max) => (typeof value === "string" ? value.trim().slice(0, max) : "");

function webAddress(raw) {
  try {
    const url = new URL(String(raw));
    return url.protocol === "https:" || url.protocol === "http:" ? url : null;
  } catch {
    return null;
  }
}

/** An address as Marley is told it: where the page is, without the long query a link can carry. */
function shortAddress(raw) {
  const url = webAddress(raw);
  return url ? url.origin + url.pathname + url.search.slice(0, 80) + url.hash.slice(0, 60) : "";
}

async function siteOpenedTabs() {
  const { siteOpened } = await chrome.storage.session.get("siteOpened");
  return siteOpened && typeof siteOpened === "object" ? siteOpened : {};
}

/** A window a Marley site tab opened is remembered under that tab, so a call on the site can carry on inside it. */
async function rememberSiteOpened(sourceTab, tabId) {
  const origin = webAddress(sourceTab?.url)?.origin;
  if (!origin || !PAIR_ORIGINS.includes(origin)) return;
  const all = await siteOpenedTabs();
  const key = String(sourceTab.id);
  all[key] = [...(Array.isArray(all[key]) ? all[key] : []).filter((id) => id !== tabId), tabId].slice(-6);
  await chrome.storage.session.set({ siteOpened: all });
}

/** The side panel works the tab in front of the owner, in the panel's own window. */
function panelScope(windowId) {
  return { panel: true, surface: "chrome", owner: "panel:" + windowId, windowId: Number.isInteger(windowId) ? windowId : undefined, defaultTabId: async () => (await activeTabOf(windowId)).id };
}

/** A call on the Marley site works the newest window that site tab opened. */
function siteScope(sender) {
  return {
    surface: "site",
    owner: "site:" + sender.tab?.id,
    siteTabId: sender.tab?.id,
    origin: webAddress(sender.origin ?? sender.tab?.url)?.origin ?? null,
    windowId: sender.tab?.windowId,
    defaultTabId: async () => {
      const opened = (await siteOpenedTabs())[String(sender.tab?.id)] ?? [];
      for (const id of [...opened].reverse()) if (await chrome.tabs.get(id).catch(() => null)) return id;
      const popups = await chrome.windows.getAll({ windowTypes: ["popup"], populate: true });
      const last = popups.flatMap((window) => window.tabs ?? []).filter((tab) => webAddress(tab.url)).pop();
      if (last) return last.id;
      throw codeError("no-window", "No other window is open from this site right now. If one should have opened, the browser may have blocked it: the owner can allow pop-ups for this site, or press that button themselves once.");
    },
  };
}

/**
 * A window the site has just opened starts blank and goes to its page a moment later (a connect window waits while the connection is prepared). The
 * wait ends when its navigation starts (webNavigation wakes it; the tab is read again at most every 250 ms in case an event was missed), then the page
 * is settled as after a press.
 */
async function pastBlank(tab) {
  const nav = watchNavigation(tab.id);
  try {
    const deadline = Date.now() + BLANK_CAP_MS;
    let current = tab;
    while (current && String(current.url ?? "").startsWith("about:blank") && !webAddress(current.pendingUrl) && !nav.state.started && !nav.state.gone && Date.now() < deadline) {
      await nav.next(Math.min(250, deadline - Date.now()));
      current = await chrome.tabs.get(current.id).catch(() => null);
    }
    if (current) await settleTab(current.id, nav);
    return current ? ((await chrome.tabs.get(current.id).catch(() => null)) ?? current) : null;
  } finally {
    nav.stop();
  }
}

async function handsTab(scope, tabId) {
  const id = Number.isInteger(tabId) ? tabId : await scope.defaultTabId();
  let tab = await chrome.tabs.get(id).catch(() => null);
  if (tab && String(tab.url ?? "").startsWith("about:blank")) tab = await pastBlank(tab);
  if (!tab) throw codeError("tab-not-found", "That tab is not open any more. List the tabs again.");
  if (String(tab.url ?? "").startsWith("about:blank")) throw codeError("still-blank", "That window is still blank: its page has not arrived yet. Look again in a moment.");
  if (!webAddress(tab.url ?? tab.pendingUrl)) throw codeError("not-a-page", "That tab shows one of Chrome's own pages, which you cannot read or use. Open a website instead.");
  await adopt(tab.id);
  return tab;
}

/** Snapshot a tab, retrying briefly when a redirect momentarily tears down document.documentElement or the JS context. */
async function snapshotTab(tabId, maxText, maxElements) {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const snap = await inPage(tabId, snapshotPage, maxText, maxElements);
      if (snap && typeof snap === "object") return snap;
    } catch (error) {
      const message = String(error?.message ?? error);
      const transient =
        error?.code === "page-error" ||
        /Execution context|Cannot find context|Frame with ID|scrollHeight|documentElement|Cannot access/i.test(message);
      if (!transient || attempt === 3) throw error;
      if (!(await chrome.tabs.get(tabId).catch(() => null))) throw error;
      await sleep(350);
    }
  }
  return inPage(tabId, snapshotPage, maxText, maxElements);
}

/** A tab as Marley reads it: its address, its text and one line per control ("ref | kind | name | what it holds"). */
async function lookAt(tabId) {
  const snap = await snapshotTab(tabId, LOOK_TEXT, LOOK_CONTROLS);
  const controls = snap.elements
    .filter((el) => el.name || el.value || el.placeholder)
    .map((el) =>
      [
        el.ref,
        el.role,
        el.name || el.placeholder || "",
        ...(el.value ? ["holds: " + el.value] : []),
        ...(el.checked === true ? ["on"] : el.checked === false ? ["off"] : []),
        ...(el.disabled ? ["switched off"] : []),
        ...(el.inViewport ? [] : ["off screen"]),
      ].join(" | "),
    );
  return { tabId, address: shortAddress(snap.url), title: clipped(snap.title, 120), text: snap.text, ...(snap.textTruncated ? { moreTextBelow: true } : {}), controls, ...(snap.elementsTruncated ? { moreControlsBelow: true } : {}) };
}

// ---------- settle by events ----------
// After a press, a key, a scroll or a new page the answer shows the page as it is once the step is over: a navigation the step started has loaded, no
// request it started is still open, and the page has not changed for QUIET_MS. Until 2026-12-15 this was fixed sleeps (400 ms, the load, then 350 ms:
// 0.75 s and more after every press even when nothing moved). What those sleeps protected, and what covers it now:
// - a navigation that starts a moment after the press (tab.status turns "loading" late): webNavigation.onBeforeNavigate fires as it is requested;
// - a save that answers after the press (a fetch, then a redraw): the step's own requests (netWatch, the debugger's Network events) are waited for;
// - a page that redraws after it loaded (a single-page app): the DOM is watched until it has been quiet for QUIET_MS (capped at QUIET_CAP_MS);
// - a navigation that starts after all that (a handler that fetched first, then moved on): the settle runs again on the new page.
const QUIET_MS = 50;
const QUIET_CAP_MS = 300;
const REQUESTS_CAP_MS = 2000;
const LOAD_CAP_MS = 15000;
const BLANK_CAP_MS = 15000;
const SETTLE_ROUNDS = 4;

const navWatchers = new Map();
const tellNav = (tabId, kind) => {
  for (const watcher of navWatchers.get(tabId) ?? []) watcher(kind);
};
chrome.webNavigation.onBeforeNavigate.addListener((details) => details.frameId === 0 && tellNav(details.tabId, "started"));
chrome.webNavigation.onCompleted.addListener((details) => details.frameId === 0 && tellNav(details.tabId, "loaded"));
chrome.webNavigation.onErrorOccurred.addListener((details) => details.frameId === 0 && tellNav(details.tabId, "loaded"));
chrome.tabs.onRemoved.addListener((tabId) => tellNav(tabId, "gone"));

/** What happens to the tab's top page from now on: whether a navigation started (and how many), whether it loaded, whether the tab closed. */
function watchNavigation(tabId) {
  const state = { started: false, loaded: false, gone: false, starts: 0 };
  let wake = null;
  const watcher = (kind) => {
    if (kind === "started") Object.assign(state, { started: true, loaded: false, starts: state.starts + 1 });
    else if (kind === "loaded") state.loaded = state.started;
    else state.gone = true;
    wake?.();
  };
  if (!navWatchers.has(tabId)) navWatchers.set(tabId, new Set());
  navWatchers.get(tabId).add(watcher);
  return {
    state,
    /** Resolves on the tab's next navigation event, or after ms at the latest. */
    next: (ms) =>
      new Promise((resolve) => {
        const timer = setTimeout(() => {
          wake = null;
          resolve();
        }, Math.max(0, ms));
        wake = () => {
          clearTimeout(timer);
          wake = null;
          resolve();
        };
      }),
    stop() {
      const watchers = navWatchers.get(tabId);
      watchers?.delete(watcher);
      if (watchers && watchers.size === 0) navWatchers.delete(tabId);
    },
  };
}

async function untilLoaded(nav, capMs) {
  const deadline = Date.now() + capMs;
  while (nav.state.started && !nav.state.loaded && !nav.state.gone && Date.now() < deadline) await nav.next(deadline - Date.now());
}

/** The requests the running step started (recorded by recordingRequests) have all answered or failed: a short poll, capped. */
async function untilRequestsDone(tabId, nav, capMs) {
  const seen = netWatch.get(tabId);
  if (!seen) return;
  const deadline = Date.now() + capMs;
  while (!nav.state.gone && Date.now() < deadline && [...seen.values()].some((request) => request.pending)) await nav.next(20);
}

/** Runs in the page: resolves once nothing in the DOM changed for quietMs, or after capMs. */
function domQuiet(quietMs, capMs) {
  return new Promise((resolve) => {
    const start = performance.now();
    let last = start;
    const observer = new MutationObserver(() => {
      last = performance.now();
    });
    observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
    const check = () => {
      const now = performance.now();
      if (now - last >= quietMs || now - start >= capMs) {
        observer.disconnect();
        resolve(Math.round(now - start));
      } else setTimeout(check, Math.max(5, quietMs - (now - last)));
    };
    setTimeout(check, quietMs);
  });
}

/** The page has stopped changing. A page that navigates away under it, or a hidden tab whose timers are slowed, ends it at the cap. */
async function quietPage(tabId) {
  let timer;
  await Promise.race([inPage(tabId, domQuiet, QUIET_MS, QUIET_CAP_MS).catch(() => null), new Promise((resolve) => (timer = setTimeout(resolve, QUIET_CAP_MS + 200)))]);
  clearTimeout(timer);
}

/** After a press or a key the page may load or redraw: wait until it has, so the answer shows what really happened. Answers how long it took. */
async function settleTab(tabId, nav) {
  const began = Date.now();
  for (let round = 0; round < SETTLE_ROUNDS && !nav.state.gone; round += 1) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) break;
    // A load that began before the watch did (a window still on its way to its page) is waited for the same way.
    if (tab.status === "loading" && !nav.state.started) Object.assign(nav.state, { started: true, loaded: false });
    await untilLoaded(nav, LOAD_CAP_MS);
    await untilRequestsDone(tabId, nav, REQUESTS_CAP_MS);
    const starts = nav.state.starts;
    if (!nav.state.gone) await quietPage(tabId);
    if (nav.state.starts === starts && (!nav.state.started || nav.state.loaded || nav.state.gone)) break;
  }
  return Date.now() - began;
}

/** Runs one action and says which tab it opened, if it opened one (a link to a new tab, a sign-in window). */
async function watchingNewTabs(tabId, run) {
  const opened = [];
  const onCreated = (tab) => opened.push(tab.id);
  chrome.tabs.onCreated.addListener(onCreated);
  const nav = watchNavigation(tabId);
  try {
    await run();
    await settleTab(tabId, nav);
  } finally {
    nav.stop();
    chrome.tabs.onCreated.removeListener(onCreated);
  }
  const newest = opened.length ? await chrome.tabs.get(opened[opened.length - 1]).catch(() => null) : null;
  if (!newest) return {};
  await adopt(newest.id);
  return { openedTab: { tabId: newest.id, title: clipped(newest.title, 80), address: shortAddress(newest.url ?? newest.pendingUrl) } };
}

const afterAction = async (tabId) => lookAt(tabId).catch(() => ({ tabId, gone: "That tab closed or moved on. Look again, or list the tabs." }));

/** Runs in the page: resolves once the page's scroll position has held still for two frames (a smooth scroll is over), or after capMs. */
function scrollStill(capMs) {
  return new Promise((resolve) => {
    const start = performance.now();
    let last = scrollX + ":" + scrollY;
    let still = 0;
    const frame = () => {
      const now = scrollX + ":" + scrollY;
      still = now === last ? still + 1 : 0;
      last = now;
      if (still >= 2 || performance.now() - start >= capMs) resolve({ x: Math.round(scrollX), y: Math.round(scrollY), height: document.documentElement?.scrollHeight ?? document.body?.scrollHeight ?? 0 });
      else requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  });
}

/** A turn of the mouse wheel in the middle of the tab, answered once the page stopped scrolling (in place of a fixed 250 ms). */
async function wheel(tabId, dy) {
  const metrics = await cdp(tabId, "Page.getLayoutMetrics");
  const viewport = metrics.cssVisualViewport ?? metrics.visualViewport;
  await cdp(tabId, "Input.dispatchMouseEvent", { type: "mouseWheel", x: viewport.clientWidth / 2, y: viewport.clientHeight / 2, deltaX: 0, deltaY: dy });
  let timer;
  await Promise.race([inPage(tabId, scrollStill, 400).catch(() => null), new Promise((resolve) => (timer = setTimeout(resolve, 600)))]);
  clearTimeout(timer);
}

// ---------- what an action sent ----------
// T9 (2026-12-13): a Save that got a 409 came back as pressed, and the call said it was done. While an action runs, the tab's requests (the
// debugger's Network events: documents, fetches and XHRs) are recorded with the status each got. A request that sends something (not a GET) and
// failed or got no answer makes the action ok: false, with that status; the answer also says whether the page changed and the control is still there.
const netWatch = new Map();
const SENT_KINDS = new Set(["Document", "Fetch", "XHR"]);
chrome.debugger.onEvent.addListener((source, method, params) => {
  const seen = netWatch.get(source.tabId);
  if (!seen) return;
  if (method === "Network.requestWillBeSent" && SENT_KINDS.has(params.type)) seen.set(params.requestId, { method: params.request.method, address: shortAddress(params.request.url), status: null, pending: true });
  else if (method === "Network.responseReceived" && seen.has(params.requestId)) Object.assign(seen.get(params.requestId), { status: params.response.status, pending: false });
  else if (method === "Network.loadingFailed" && seen.has(params.requestId) && !params.canceled) seen.get(params.requestId).pending = false;
});

async function recordingRequests(tabId, run) {
  await cdp(tabId, "Network.enable", {}).catch(() => {});
  const seen = new Map();
  netWatch.set(tabId, seen);
  try {
    await run();
    // Usually nothing is open by now (the settle waited for these requests); a save still on its way is read as it answers, at most 3 s.
    for (let tries = 0; tries < 150 && [...seen.values()].some((request) => request.pending); tries += 1) await sleep(20);
  } finally {
    netWatch.delete(tabId);
  }
  const requests = [...seen.values()].slice(0, 12).map(({ pending, ...request }) => (pending ? { ...request, pending: true } : request));
  const failed = requests.find((request) => request.method !== "GET" && !request.pending && (request.status === null || request.status >= 400));
  return { ok: !failed, ...(failed ? { status: failed.status, failedRequest: failed } : {}), ...(requests.length ? { requests } : {}) };
}

/** A short mark of the tab's page (its address and text), to tell whether an action changed it. */
function pageMark() {
  const text = location.href + "\n" + (document.body?.innerText ?? "");
  let hash = 0;
  for (let i = 0; i < text.length; i += 1) hash = (hash * 31 + text.charCodeAt(i)) | 0;
  return String(hash) + ":" + text.length;
}

function refStillThere(ref) {
  const element = window.__marley?.byRef.get(ref)?.deref();
  return Boolean(element && element.isConnected && element.getClientRects().length > 0);
}

const markOf = (tabId) => inPage(tabId, pageMark).catch(() => null);

// Controls are listed as "ref | kind | name | …": a ref passed with the rest of its line is still that ref.
const refOf = (raw) => String(raw ?? "").split(" | ")[0].trim();

// ---------- a change goes through the owner's word ----------
// Reading, going to an address, opening a tab, scrolling and following a link change nothing and go ahead. Before any other press, a submit or a key
// that acts on the control in focus, the caller's server judges two things from the control's facts, the page and the call's last lines (scope.ask,
// set by the side panel or the Marley site, never by a tool call): whether the press changes something in the owner's accounts, and whether the
// owner's own words asked for it. A press that changes nothing goes ahead, and so does one they asked for (their ask, or their yes to Marley's
// question about it). Any other is held and answered askFirst: Marley asks out loud and makes the same press again on their yes, and the check of
// that press reads the yes in the lines. Nothing is remembered between two checks, so a yes nobody said cannot be on record. No answer within
// PRESS_CHECK_MS, or any failure, holds the press.
// Two things let a press through unchecked: the tab of a step the owner said OK to under "Needs you" (open_step arms it until the step is finished
// or the tab closes), and the owner's own tap on OK in the side panel for exactly that press.
const stepTabs = new Map();
const ASK_FIRST = "That press changes something the owner did not ask for. Ask them out loud, in one sentence that names the button and what it changes (from what to what, as the page shows it). On their yes, make this same press again; on their no, leave it.";
const okToChange = (tabId) => stepTabs.has(tabId);
chrome.tabs.onRemoved.addListener((tabId) => { stepTabs.delete(tabId); tappedOk.delete(tabId); typedLately.delete(tabId); });
// The owner's tap on OK for one held press (the side panel's card): exactly that press, in that tab, goes ahead once within a minute.
const tappedOk = new Map();
const TAPPED_OK_MS = 60_000;
function takeTap(tabId, ref, action) {
  const tap = tappedOk.get(tabId);
  if (!tap || tap.until < Date.now() || tap.ref !== (ref ?? null) || tap.action !== action) return false;
  tappedOk.delete(tabId);
  return true;
}
// What Marley wrote into each tab lately (the last few fields, each with its name), for the check of the press that follows: the judge compares it
// with what the owner asked for (a Save after a new budget).
const typedLately = new Map();
const TYPED_KEPT_MS = 3 * 60_000;
const TYPED_FIELDS = 3;
function noteTyped(tabId, field, text) {
  const fresh = (typedLately.get(tabId) ?? []).filter((entry) => Date.now() - entry.at < TYPED_KEPT_MS && entry.field !== field);
  typedLately.set(tabId, [...fresh, { field, text: clipped(text, 120), at: Date.now() }].slice(-TYPED_FIELDS));
}
const typedIn = (tabId) => (typedLately.get(tabId) ?? []).filter((entry) => Date.now() - entry.at < TYPED_KEPT_MS).map((entry) => (entry.field ? entry.field + ": " : "") + entry.text).join("; ");

/**
 * The call's lines are JSON ({lines: [{who, said}]}, the server's press-check.ts callLines): a cut would break it and read as no lines, so a purpose is
 * passed whole, or dropped when it is longer than any call's last lines (the server's own PURPOSE_MAX).
 */
const PURPOSE_MAX = 12_000;
const wholePurpose = (value) => (typeof value === "string" && value.length <= PURPOSE_MAX ? value : "");
const PRESS_CHECK_MS = 4000;
async function pressJudged(scope, tabId, ref, action, typedNow) {
  const ask = scope.ask;
  const held = { changes: true, asked: false, why: "" };
  if (!ask?.origin) return held;
  try {
    const [element, tab] = await Promise.all([inPage(tabId, describeControl, ref), chrome.tabs.get(tabId)]);
    // Nothing at that ref: the page moved on (a list re-rendered). That is a stale ref to look again for, never a press to ask about.
    if (!element) return { stale: true };
    const typed = [typedIn(tabId), typedNow ? "about to write: " + clipped(typedNow, 120) : ""].filter(Boolean).join("; ");
    const response = await fetch(ask.origin + "/api/living-os/extension", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Marley-Extension": "copilot-" + chrome.runtime.getManifest().version },
      body: JSON.stringify({ op: "press_check", action, element: scope.key ? { ...element, key: scope.key } : element, page: { url: tab.url ?? "", title: tab.title ?? "" }, typed, purpose: String(ask.purpose ?? "") }),
      credentials: "include",
      signal: AbortSignal.timeout(PRESS_CHECK_MS),
    });
    const data = await response.json();
    // A key acts on the control in focus: its name goes on the question's card.
    const on = ref ? "" : clipped(element.label || element.text || "", 60);
    if (data?.ok !== true) return { ...held, on };
    // Only a clear "changes nothing" or a clear "they asked for it" lets a press through.
    return { changes: data.changes !== false, asked: data.asked === true, why: String(data.why ?? ""), on };
  } catch {
    return held;
  }
}

/** Lets a press through, or throws: stale-ref when the control is gone, ask-first when it changes something the owner did not ask for. */
async function passPress(scope, tabId, ref, action, typedNow) {
  // The owner's yes on the set-up page covers a window that page opened (mayChange: okToChange or okFromSite), as a press they made themselves.
  if ((await mayChange(scope, tabId)) || takeTap(tabId, ref, action)) return;
  const judged = await pressJudged(scope, tabId, ref, action, typedNow);
  if (judged.stale) throw codeError("stale-ref", "That control is not on the page any more: call browser_look again and use a ref from it.");
  // Never a refusal: the press comes back as a question for the owner, with what the side panel needs to show it and to let their tap through.
  if (judged.changes && !judged.asked) throw Object.assign(codeError("ask-first", ASK_FIRST), { held: { why: judged.why, tabId, ref: ref ?? null, action, ...(scope.key ? { key: scope.key } : {}), ...(judged.on ? { on: judged.on } : {}) } });
}

const ACTING_KEYS = new Set(["Space", " ", "Delete", "Backspace"]);

/**
 * A sign-in the owner asked Marley to do for them on the Marley site (scope.siteOk, the site tab that said so): their yes covers the presses in a
 * window that tab itself opened, and no other tab. A password, a code or a card number stays theirs to type (the secret-field check does not move).
 */
async function okFromSite(scope, tabId) {
  if (!Number.isInteger(scope.siteOk)) return false;
  return ((await siteOpenedTabs())[String(scope.siteOk)] ?? []).includes(tabId);
}
const mayChange = async (scope, tabId) => okToChange(tabId) || (await okFromSite(scope, tabId));

// ---------- one piece of work: the hands' own loop (HANDS-CONTRACT v1, 2026-12-15) ----------
// browser_do: the call names a piece of work (goal) and the words to write (values), and the hands carry it through: look -> hands_next (one decision
// on Marley's server) -> the press gate -> act -> settle by events, until it is done, a step is the owner's (theirs), a press needs their yes
// (ask_first), the decision is unsure (blocked) or the budget is spent. Each step of the call's model costs a spoken turn; this loop costs none.
// The press gate is the one a single browser_click goes through (an OK'd step's tab, the site owner's yes for a window that site opened, a plain link,
// or a press judged to change nothing); the judgement comes from hands_next, so press_check is not asked a second time.
// The side panel runs the whole loop here (HANDS.do, its server asked with the panel's own origin). The Marley site runs it one decision at a time
// (do_begin, do_step): the site asks its own server with the owner's session, and every action still runs here, behind the same gate.
const DO_MAX_ACTIONS = 12;
const DO_MAX_DECISIONS = 20;
// Under the 45 s a caller on the Marley site waits for one answer (extension-client.ts askExtension), with room for the last look.
const DO_MAX_MS = 40000;
const DO_DECIDE_MS = 9000;
const DO_PICTURE_WIDTH = 1024;
const DO_VALUE_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/;
const PRESS_KINDS = new Set(["click", "submit", "double_click", "drag", "set_value", "point"]);
const runs = new Map();
const runOfTab = new Map();

/** Runs in the page: resolves on the page's first change (a navigation ends it too), or after capMs. */
function domChange(capMs) {
  return new Promise((resolve) => {
    const observer = new MutationObserver(() => {
      observer.disconnect();
      resolve(true);
    });
    observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
    setTimeout(() => {
      observer.disconnect();
      resolve(false);
    }, capMs);
  });
}

/** One action of the loop, with what it sent, whether it changed the page and which tab it opened. Only in a tab of Marley's group (marleyTab). */
async function acting(tabId, run) {
  await marleyTab(tabId);
  let opened = {};
  let extra = {};
  const before = await markOf(tabId);
  const sent = await recordingRequests(tabId, async () => {
    opened = await watchingNewTabs(tabId, async () => {
      extra = (await run()) ?? {};
    });
  });
  const after = await markOf(tabId);
  return { ...sent, pageChanged: before === null || after === null || before !== after, ...extra, ...opened };
}

const LOOP_ACTS = {
  async click(tabId, next) {
    return acting(tabId, async () => {
      const point = await inPage(tabId, locateRef, next.ref);
      await clickAt(tabId, point.x, point.y, 1);
      return point.covered ? { covered: point.coveredBy ?? "another element" } : {};
    });
  },
  async type(tabId, next, run) {
    const value = run.values.get(next.value);
    if (!value) throw codeError("no-value", "No value of that name was given.");
    run.typed = value.text;
    return acting(tabId, () => cloudType({ tabId, ref: next.ref, text: value.text, clear: true }));
  },
  async submit(tabId, next) {
    return acting(tabId, () => cloudType({ tabId, ref: next.ref, text: "", clear: false, submit: true }));
  },
  async key(tabId, next) {
    if (next.key !== "Escape") throw codeError("invalid-request", "Only Escape is pressed on its own here.");
    return acting(tabId, () => pressKey(tabId, "Escape"));
  },
  async scroll(tabId, next) {
    await wheel(tabId, next.direction === "up" ? -650 : 650);
    return {};
  },
  // Gestures (gesture_spike.mjs, 2026-12-15: each 20-120 ms on its fixture), through the bridge's own verbs (gestures.js): one implementation for
  // both. A hover and a right click open things and change nothing. A password or code field is never their target (secret-field ends the run as theirs).
  async hover(tabId, next) {
    return acting(tabId, async () => {
      await gestureKit.handlers.hover({ tabId, ref: next.ref });
    });
  },
  async double_click(tabId, next) {
    return acting(tabId, async () => {
      await gestureKit.handlers.dblclick({ tabId, ref: next.ref });
    });
  },
  async right_click(tabId, next) {
    return acting(tabId, async () => {
      await gestureKit.handlers.contextmenu({ tabId, ref: next.ref });
    });
  },
  async drag(tabId, next) {
    if (!/^e[0-9]{1,6}$/.test(String(next.toRef ?? ""))) throw codeError("invalid-request", "A drag needs the ref of where it goes.");
    return acting(tabId, async () => {
      await gestureKit.handlers.drag({ tabId, ref: next.ref, to: { ref: next.toRef } });
    });
  },
  // A slider is set to the value's number: the arrow keys, or dragged along its track when the keys do not move it. One that will not read the
  // number fails, and the next decision sees why.
  async set_value(tabId, next, run) {
    const value = run.values.get(next.value);
    const want = Number(String(value?.text ?? "").trim());
    if (!value || !Number.isFinite(want)) throw codeError("no-value", "A slider is set to a number, and no value of that name is one.");
    return acting(tabId, async () => {
      const { now } = await gestureKit.handlers.setValue({ tabId, ref: next.ref, value: want });
      return { reads: now };
    });
  },
  async point(tabId, next) {
    const x = Number(next.x);
    const y = Number(next.y);
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 1000 || y < 0 || y > 1000) throw codeError("invalid-request", "Give x and y between 0 and 1000.");
    const metrics = await cdp(tabId, "Page.getLayoutMetrics");
    const viewport = metrics.cssVisualViewport ?? metrics.visualViewport;
    const px = (x / 1000) * Math.max(1, viewport.clientWidth);
    const py = (y / 1000) * Math.max(1, viewport.clientHeight);
    return acting(tabId, () => clickAt(tabId, px, py, 1));
  },
  async wait(tabId) {
    const nav = watchNavigation(tabId);
    try {
      await Promise.race([nav.next(2500), inPage(tabId, domChange, 2500).catch(() => null)]);
      await settleTab(tabId, nav);
    } finally {
      nav.stop();
    }
    return {};
  },
};

/** Up to this long after a press with no visible effect, the loop waits for the page's first change. */
const LATE_EFFECT_MS = 1000;
/** Whether the page changes (a navigation starts, or its DOM moves) within LATE_EFFECT_MS; settles it when it does. */
async function lateEffect(tabId) {
  const nav = watchNavigation(tabId);
  try {
    const moved = await Promise.race([nav.next(LATE_EFFECT_MS).then(() => nav.state.starts > 0 || nav.state.gone), inPage(tabId, domChange, LATE_EFFECT_MS).catch(() => false)]);
    if (moved && !nav.state.gone) await settleTab(tabId, nav);
    return Boolean(moved);
  } finally {
    nav.stop();
  }
}

/** In words, what one action did, for the call's answer and the next decision's history. */
function didOf(next, run) {
  const on = run.labels.get(next.ref) ?? "";
  if (next.kind === "click") return { did: "pressed", on };
  if (next.kind === "type") return { did: "wrote the value " + next.value + " into", on };
  if (next.kind === "submit") return { did: "pressed Enter in", on };
  if (next.kind === "key") return { did: "pressed the " + next.key + " key", on: "" };
  if (next.kind === "scroll") return { did: "scrolled " + (next.direction === "up" ? "up" : "down"), on: "" };
  if (next.kind === "wait") return { did: "waited for the page", on: "" };
  if (next.kind === "drag") return { did: "dragged", on: on + (run.labels.get(next.toRef) ? " onto " + run.labels.get(next.toRef) : "") };
  if (next.kind === "set_value") return { did: "set to the value " + next.value, on };
  if (next.kind === "point") return { did: "pressed on screen", on: "" };
  return { did: next.kind.split("_").join(" "), on };
}

/** The controls' facts as press_check reads them, all in one evaluation (describeControl runs in the page on its own). */
async function describeAll(tabId, refs) {
  const expression = "((describe, refs) => Object.fromEntries(refs.map((ref) => [ref, describe(ref)])))(" + describeControl.toString() + ", " + JSON.stringify(refs) + ")";
  const result = await cdp(tabId, "Runtime.evaluate", { expression, returnByValue: true });
  return result.result?.value ?? {};
}

const GRID_COLUMNS = 8;
const GRID_ROWS = 6;

/**
 * Downscales a JPEG screenshot in the service worker (avoiding CDP clip/scale, which triggers Chromium's temporary SetDeviceMetricsOverride
 * compositor resize and visibly flickers the tab on macOS), paints opaque redaction boxes over secret rects without mutating the live DOM,
 * and optionally draws the 8x6 A-H / 1-6 grid matching hands-step.ts.
 */
async function processDecisionJpeg(base64, { maxWidth = DO_PICTURE_WIDTH, redact = null, gridded = false } = {}) {
  if (typeof OffscreenCanvas === "undefined" || typeof createImageBitmap !== "function") return null;
  const raw = atob(base64);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
  const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/jpeg" }));
  try {
    const scale = Math.min(1, maxWidth / Math.max(1, bitmap.width));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(bitmap, 0, 0, width, height);
    if (redact && Array.isArray(redact.boxes) && redact.boxes.length > 0 && redact.vw > 0 && redact.vh > 0) {
      const sx = width / redact.vw;
      const sy = height / redact.vh;
      ctx.fillStyle = "#111111";
      for (const box of redact.boxes) {
        const pad = 2;
        ctx.fillRect(
          Math.max(0, Math.floor(box.x * sx) - pad),
          Math.max(0, Math.floor(box.y * sy) - pad),
          Math.ceil(box.w * sx) + pad * 2,
          Math.ceil(box.h * sy) + pad * 2,
        );
      }
    }
    if (gridded) {
      const cellW = width / GRID_COLUMNS;
      const cellH = height / GRID_ROWS;
      ctx.lineWidth = 1;
      ctx.strokeStyle = "rgba(0, 120, 255, 0.45)";
      for (let col = 1; col < GRID_COLUMNS; col += 1) {
        const x = Math.round(col * cellW) + 0.5;
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, height);
        ctx.stroke();
      }
      for (let row = 1; row < GRID_ROWS; row += 1) {
        const y = Math.round(row * cellH) + 0.5;
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(width, y);
        ctx.stroke();
      }
      ctx.font = "bold 12px sans-serif";
      ctx.textBaseline = "top";
      for (let row = 0; row < GRID_ROWS; row += 1) {
        for (let col = 0; col < GRID_COLUMNS; col += 1) {
          const label = String.fromCharCode(65 + col) + String(row + 1);
          const x = Math.round(col * cellW) + 3;
          const y = Math.round(row * cellH) + 3;
          ctx.fillStyle = "rgba(255, 255, 255, 0.78)";
          ctx.fillRect(x - 1, y - 1, 20, 14);
          ctx.fillStyle = "rgba(0, 70, 180, 0.92)";
          ctx.fillText(label, x + 1, y);
        }
      }
    }
    const blob = await canvas.convertToBlob({ type: "image/jpeg", quality: gridded ? 0.65 : 0.6 });
    const out = new Uint8Array(await blob.arrayBuffer());
    let bin = "";
    for (let i = 0; i < out.length; i += 0x8000) bin += String.fromCharCode(...out.subarray(i, i + 0x8000));
    const encoded = btoa(bin);
    return encoded.length <= 1400000 ? encoded : null;
  } finally {
    bitmap.close();
  }
}

/** A picture of the tab for the decision: none while a key is held; secret rects are redacted offscreen without touching the live DOM or triggering CDP clip resize flicker. */
async function decisionPicture(tabId, gridded = false) {
  if (await held()) return null;
  const canOffscreen = typeof OffscreenCanvas !== "undefined" && typeof createImageBitmap === "function";
  let domBlurred = false;
  try {
    const redact = await inPage(tabId, secretBoxes).catch(() => null);
    if (!canOffscreen && (!redact || redact.boxes.length > 0)) {
      await inPage(tabId, blurSecrets).catch(() => {});
      domBlurred = true;
    }
    let rawBase64 = null;
    // Prefer captureVisibleTab for an active visible tab: reads the GPU compositor frame directly with zero CDP viewport/compositor flicker.
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (tab?.active && Number.isInteger(tab.windowId)) {
      const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "jpeg", quality: 65 }).catch(() => null);
      if (typeof dataUrl === "string" && dataUrl.startsWith("data:image/jpeg;base64,")) {
        rawBase64 = dataUrl.slice("data:image/jpeg;base64,".length);
      }
    }
    if (!rawBase64) {
      // Unclipped Page.captureScreenshot avoids Chromium's SetDeviceMetricsOverride resize flash; downscaling happens offscreen below.
      const shot = await cdp(tabId, "Page.captureScreenshot", { format: "jpeg", quality: 60, optimizeForSpeed: true });
      rawBase64 = shot?.data ?? null;
    }
    if (!rawBase64) return null;
    if (canOffscreen) {
      const processed = await processDecisionJpeg(rawBase64, { maxWidth: DO_PICTURE_WIDTH, redact, gridded }).catch(() => null);
      if (processed) return { data: processed, mimeType: "image/jpeg", gridded };
      // If offscreen redaction failed while secrets exist on screen, refuse rather than leak unredacted pixels.
      if (redact && redact.boxes.length > 0) return null;
    }
    if (rawBase64.length > 1400000) return null;
    return { data: rawBase64, mimeType: "image/jpeg", gridded: false };
  } catch {
    return null;
  } finally {
    if (domBlurred) await inPage(tabId, unblurSecrets).catch(() => {});
  }
}

/** The look a decision is made from: the page's controls and text with every given value shown by its name, never its text. */
async function decisionRequest(run) {
  const tab = await chrome.tabs.get(run.tabId).catch(() => null);
  if (!tab) return { end: await endRun(run, "closed") };
  let snap;
  try {
    snap = await snapshotTab(run.tabId, LOOK_TEXT, LOOK_CONTROLS);
  } catch (error) {
    if (!(await chrome.tabs.get(run.tabId).catch(() => null))) return { end: await endRun(run, "closed") };
    throw error;
  }
  const shown = [...run.values].filter(([, value]) => value.text.length >= 3).sort((a, b) => b[1].text.length - a[1].text.length);
  const mask = (text) => shown.reduce((out, [name, value]) => out.split(value.text).join("⟨value " + name + "⟩"), String(text ?? ""));
  const pressCheck = Boolean(run.scope.ask?.origin) && !(await mayChange(run.scope, run.tabId));
  run.labels = new Map();
  const controls = [];
  for (const el of snap.elements) {
    if (el.disabled || !(el.name || el.value || el.placeholder)) continue;
    const label = mask(el.name || el.placeholder || "");
    const holding = el.value ? shown.find(([, value]) => value.text === el.value) : undefined;
    const state = el.checked === true ? "on" : el.checked === false ? "off" : el.expanded === true ? "open" : el.expanded === false ? "closed" : "";
    run.labels.set(el.ref, (el.role + " " + (label ? '"' + label.slice(0, 60) + '"' : "")).trim());
    controls.push({ ref: el.ref, role: el.role, label, ...(Array.isArray(el.gestures) && el.gestures.length ? { gestures: el.gestures } : {}), ...(el.value ? { value: holding ? "the value " + holding[0] : mask(el.value) } : {}), ...(state ? { state } : {}), ...(el.inViewport ? {} : { offscreen: true }) });
  }
  if (pressCheck && controls.length) {
    const facts = await describeAll(run.tabId, controls.map((control) => control.ref)).catch(() => ({}));
    for (const control of controls) if (facts[control.ref]) control.facts = Object.fromEntries(Object.entries(facts[control.ref]).map(([key, value]) => [key, mask(value)]));
  }
  const shot = await decisionPicture(run.tabId, controls.length < 4);
  run.decisions += 1;
  return {
    request: {
      surface: run.scope.surface ?? "chrome",
      goal: run.goal,
      values: [...run.values].map(([name, value]) => ({ name, about: value.about })),
      page: { url: shortAddress(snap.url), title: clipped(snap.title, 200) },
      controls,
      text: mask(snap.text),
      history: run.history.slice(-12),
      typed: run.typed,
      purpose: String(run.scope.ask?.purpose ?? ""),
      ...(shot ? { picture: { data: shot.data, mimeType: shot.mimeType }, ...(shot.gridded ? { gridded: true } : {}) } : {}),
      step: run.decisions,
      pressCheck,
    },
  };
}

/**
 * The gate of a single press (passPress's rule, R19): an OK'd step's tab or the site owner's yes for a window that site opened, the owner's tap on
 * OK for exactly that press, a plain link, or a press judged to change nothing or asked for in the owner's own words. Anything else is held.
 * When this loop asked hands_next itself (HANDS.do), its judgement stands in for press_check (not asked twice). A judgement a page hands over
 * (do_step) is not taken on its word: that press gets the same press_check a single browser_click gets. Null lets the press through, else the held press.
 */
async function loopGate(run, next, press) {
  const action = next.kind === "submit" ? "submit" : "click";
  if ((await mayChange(run.scope, run.tabId)) || takeTap(run.tabId, next.ref ?? null, action)) return null;
  if (next.kind === "point") return { why: "Pressing a spot on screen needs the owner's OK.", tabId: run.tabId, ref: null, action, ...(run.scope.key ? { key: run.scope.key } : {}) };
  if (next.kind === "click" && (await inPage(run.tabId, pressNavigates, next.ref).catch(() => false))) return null;
  const judged = run.selfDecided && press ? { changes: press.changes !== false, asked: press.asked === true, why: String(press.why ?? "") } : await pressJudged(run.scope, run.tabId, next.ref, action, next.kind === "submit" ? run.typed : "");
  if (judged.stale) return { stale: true };
  if (!judged.changes || judged.asked) return null;
  const label = run.labels.get(next.ref);
  return { why: judged.why, tabId: run.tabId, ref: next.ref ?? null, action, ...(label ? { label } : {}), ...(run.scope.key ? { key: run.scope.key } : {}), ...(judged.on ? { on: judged.on } : {}) };
}

/** Acts on one decision (its action, then its follow-ups while they need no new judgement). Answers { end } when the run is over. */
async function applyDecision(run, decision) {
  if (!decision || decision.ok !== true || !decision.next) return { end: await endRun(run, "blocked", { why: String(decision?.reason ?? "no decision") }) };
  const first = decision.next;
  if (first.kind === "done") return { end: await endRun(run, "done") };
  if (first.kind === "theirs") return { end: await endRun(run, "theirs", { theirs: String(decision.theirs ?? "other") }) };
  if (first.kind === "blocked") return { end: await endRun(run, "blocked", { likeliest: Array.isArray(decision.likeliest) ? decision.likeliest.slice(0, 2).map(String) : [] }) };
  const actions = [first, ...(Array.isArray(decision.plan) ? decision.plan : [])];
  for (let index = 0; index < actions.length; index += 1) {
    const next = actions[index];
    if (!next || typeof next.kind !== "string") break;
    // Taken back (the call withdrew the tool call, or it ended): nothing more is pressed, follow-ups included.
    if (!runs.has(run.id)) return { end: { state: run.cancelled ? "cancelled" : "replaced", steps: run.steps } };
    if (run.actions >= DO_MAX_ACTIONS || Date.now() - run.began > DO_MAX_MS) return { end: await endRun(run, "budget") };
    if (next.ref !== undefined && !/^e[0-9]{1,6}$/.test(String(next.ref))) break;
    // The same press on the same control while the page has not changed since: never made blind a second time (a late Approve or Send).
    if (PRESS_KINDS.has(next.kind) && run.lastPress && run.lastPress.kind === next.kind && run.lastPress.ref === next.ref && run.lastPress.toRef === (next.toRef ?? null) && run.lastPress.x === (next.x ?? null) && run.lastPress.y === (next.y ?? null) && !run.changedSincePress) {
      const tried = didOf(next, run);
      return { end: await endRun(run, "blocked", { why: "That press was made already and the page did not change after it, so it was not made again.", tried: (tried.did + " " + tried.on).trim() }) };
    }
    if (PRESS_KINDS.has(next.kind)) {
      // A follow-up's press was never judged by the decision: on the panel it goes back to a new decision unless an OK covers it.
      const held = await loopGate(run, next, index === 0 ? decision.press : null);
      if (held?.stale) break;
      if (held && index > 0 && run.selfDecided) break;
      // Held: the same answer a held browser_click gives (a question for the owner, never a refusal); only the side panel gets its card.
      if (held) return { end: await endRun(run, "ask_first", { pressed: false, askFirst: true, press: didOf(next, run).on, ...(held.why ? { why: held.why } : {}), next: ASK_FIRST, ...(run.scope.panel ? { held } : {}) }) };
    }
    const act = LOOP_ACTS[next.kind];
    const said = didOf(next, run);
    if (!act) {
      run.history.push("could not " + said.did + " " + said.on + ": these hands cannot do that here");
      break;
    }
    try {
      const result = await act(run.tabId, next, run);
      run.actions += 1;
      let changed = result.pageChanged !== false || Boolean(result.openedTab) || Boolean(result.requests?.length);
      // A press that sent nothing, started no navigation and changed nothing yet: its effect can come late. The next look waits for the first
      // change, up to LATE_EFFECT_MS (@marshal/browser's expected navigation), so a late effect is seen before anything is pressed again.
      if (PRESS_KINDS.has(next.kind) && !changed) changed = await lateEffect(run.tabId);
      if (PRESS_KINDS.has(next.kind)) {
        run.lastPress = { kind: next.kind, ref: next.ref, toRef: next.toRef ?? null, x: next.x ?? null, y: next.y ?? null };
        run.changedSincePress = changed;
      } else if (changed) run.changedSincePress = true;
      run.steps.push(said);
      run.history.push(said.did + " " + said.on + (!changed ? " (the page did not change)" : "") + (result.ok === false ? " (what it sent failed" + (result.status ? ", " + result.status : "") + ")" : "") + (result.covered ? " (something covered it: " + result.covered + ")" : ""));
      if (result.openedTab) run.history.push("a new tab opened: " + result.openedTab.address);
      // A press whose request its server refused (an HTTP error: T9's Save that got 409) failed, and so did one after which nothing on the page moved.
      // A request that got no answer at all while the press visibly moved the page on is the page's own side request (s11, 2026-12-15: Fivetran's
      // analytics POST after Klaviyo's Continue, which had already moved the card on to its sign-in choice): the next decision reads it in the
      // history, with the page as it is now.
      const movedOn = result.pageChanged === true || Boolean(result.openedTab);
      if (result.ok === false && (Number.isInteger(result.status) || !movedOn)) return { end: await endRun(run, "blocked", { why: "What that press sent failed" + (result.status ? " (" + result.status + ")" : "") + ".", failedRequest: result.failedRequest }) };
    } catch (error) {
      if (error?.code === "secret-field") return { end: await endRun(run, "theirs", { theirs: "password_or_code" }) };
      if (error?.code === "framed-field") return { end: await endRun(run, "theirs", { theirs: "a field inside an embedded frame" }) };
      if (!(await chrome.tabs.get(run.tabId).catch(() => null))) return { end: await endRun(run, "closed") };
      // A control that moved or something covering it: the next decision looks again.
      run.history.push("could not " + said.did + " " + said.on + ": " + clipped(String(error?.message ?? error), 120));
      break;
    }
    if (!(await chrome.tabs.get(run.tabId).catch(() => null))) return { end: await endRun(run, "closed") };
  }
  return {};
}

/** The run's answer to the call: how it ended, the steps it took, and the tab as it is now (or that the window closed). */
async function endRun(run, state, extra = {}) {
  runs.delete(run.id);
  if (runOfTab.get(run.tabId) === run.id) runOfTab.delete(run.tabId);
  const look = (await chrome.tabs.get(run.tabId).catch(() => null)) ? await lookAt(run.tabId).catch(() => null) : null;
  return {
    state: !look && state !== "theirs" && state !== "ask_first" ? "closed" : state,
    steps: run.steps,
    ...extra,
    ...(look ? { look } : { window: "closed: it closed itself after the last step, as a sign-in window does when it is finished" }),
    seconds: Math.round((Date.now() - run.began) / 100) / 10,
  };
}

async function beginRun(scope, { goal, values, tabId, url }) {
  const what = clipped(goal, 400);
  if (!what) throw codeError("invalid-request", "Say what the work is for (goal).");
  let targetTabId = tabId;
  if (typeof url === "string" && url.trim()) {
    const opened = await HANDS.open(scope, { url });
    targetTabId = opened.tabId ?? opened.tab?.tabId ?? targetTabId;
  }
  const tab = await handsTab(scope, targetTabId);
  const given = new Map();
  for (const [index, value] of (Array.isArray(values) ? values : []).slice(0, 8).entries()) {
    if (!value || typeof value.text !== "string" || !value.text) continue;
    const name = DO_VALUE_NAME.test(String(value.name ?? "")) ? String(value.name) : "value" + (index + 1);
    given.set(name, { text: value.text.slice(0, 2000), about: clipped(value.about ?? "", 120) });
  }
  const old = runOfTab.get(tab.id);
  if (old) runs.delete(old);
  const run = { id: crypto.randomUUID(), owner: scope.owner, scope, tabId: tab.id, goal: what, values: given, history: [], steps: [], labels: new Map(), typed: "", began: Date.now(), actions: 0, decisions: 0 };
  runs.set(run.id, run);
  runOfTab.set(tab.id, run.id);
  return run;
}

/** The panel's server answers hands_next with the panel's session (the same door and header as the press check). */
async function decideOnServer(run, request) {
  const origin = run.scope.ask?.origin;
  if (!origin) return { ok: false, reason: "no_server" };
  try {
    const response = await fetch(origin + "/api/living-os/extension", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Marley-Extension": "copilot-" + chrome.runtime.getManifest().version },
      body: JSON.stringify({ op: "hands_next", ...request }),
      credentials: "include",
      signal: AbortSignal.timeout(DO_DECIDE_MS),
    });
    return await response.json();
  } catch (error) {
    return { ok: false, reason: String(error?.name === "TimeoutError" ? "decision_late" : "decision_failed") };
  }
}

/** A run its caller never ended (a site tab that closed mid-run) stops holding its tab this long after its own budget. */
const RUN_ABANDONED_MS = 15000;
const HANDS_WORKING = "Marley's hands are carrying a piece of work through in this tab right now, so nothing is pressed here beside them. Wait for that work's answer (offer_connect's your_hands, or browser_do's): it says how the work ended and what the tab shows.";
/**
 * A single press in a tab a piece of work is running in is refused (fh-1, 2026-12-15: the call pressed a ref it remembered from an earlier window
 * while offer_connect's hands were working in this one). The run's own actions do not come through here.
 */
function freeOfRun(tabId) {
  const run = runs.get(runOfTab.get(tabId) ?? "");
  if (!run) return;
  if (Date.now() - run.began > DO_MAX_MS + RUN_ABANDONED_MS) {
    runs.delete(run.id);
    runOfTab.delete(tabId);
    return;
  }
  throw codeError("hands-working", HANDS_WORKING);
}

const runOf = (scope, runId) => {
  const run = runs.get(String(runId ?? ""));
  if (!run || run.owner !== scope.owner) throw codeError("no-run", "That piece of work is over or was replaced. Start it again with browser_do.");
  // The newest word of the caller counts: a yes taken back on the site's card holds the next press.
  run.scope = scope;
  return run;
};

const HANDS = {
  // One piece of work from start to finish (the side panel's call): the whole loop runs here.
  async do(scope, params) {
    const run = await beginRun(scope, params ?? {});
    run.selfDecided = true;
    for (let round = 0; round < DO_MAX_DECISIONS; round += 1) {
      if (!runs.has(run.id)) return { state: run.cancelled ? "cancelled" : "replaced", steps: run.steps };
      if (Date.now() - run.began > DO_MAX_MS) return endRun(run, "budget");
      const asked = await decisionRequest(run);
      if (asked.end) return asked.end;
      const applied = await applyDecision(run, await decideOnServer(run, asked.request));
      if (applied.end) return applied.end;
    }
    return endRun(run, "budget");
  },
  // The same loop driven by the Marley site, one decision at a time: begin answers the first look to decide from.
  async do_begin(scope, params) {
    const run = await beginRun(scope, params ?? {});
    const asked = await decisionRequest(run);
    return asked.end ?? { runId: run.id, request: asked.request };
  },
  // The site's decision for the last look: it is acted on here, behind the same gate, and the next look comes back, or how the work ended.
  async do_step(scope, { runId, decision }) {
    const run = runOf(scope, runId);
    if (run.decisions >= DO_MAX_DECISIONS || Date.now() - run.began > DO_MAX_MS) return endRun(run, "budget");
    const applied = await applyDecision(run, decision);
    if (applied.end) return applied.end;
    const asked = await decisionRequest(run);
    return asked.end ?? { runId: run.id, request: asked.request };
  },
  // The caller took the work back (its call withdrew the tool call, or the call ended): that run, or without runId every run of this caller,
  // ends before its next action.
  async do_cancel(scope, { runId } = {}) {
    const mine = runId ? [runs.get(String(runId))].filter((run) => run && run.owner === scope.owner) : [...runs.values()].filter((run) => run.owner === scope.owner);
    for (const run of mine) run.cancelled = true;
    const ended = [];
    for (const run of mine) ended.push(await endRun(run, "cancelled"));
    return ended[0] ?? { state: "cancelled" };
  },
  async look(scope, { tabId }) {
    return lookAt((await handsTab(scope, tabId)).id);
  },
  async click(scope, { tabId, ref }) {
    const tab = await handsTab(scope, tabId);
    freeOfRun(tab.id);
    // The check HANDLERS.click made before its press: a tab outside Marley's group is never pressed in.
    await marleyTab(tab.id);
    if (!(await inPage(tab.id, pressNavigates, refOf(ref)))) await passPress(scope, tab.id, refOf(ref), "click");
    let note = {};
    let opened = {};
    const before = await markOf(tab.id);
    const sent = await recordingRequests(tab.id, async () => {
      opened = await watchingNewTabs(tab.id, async () => {
        // The press itself, with no wait after it: the settle that follows waits for what it set off.
        const point = await inPage(tab.id, locateRef, refOf(ref));
        await clickAt(tab.id, point.x, point.y, 1);
        if (point.covered) note = { note: "Something covers that control (" + (point.coveredBy ?? "another element") + "): the press may have landed on it." };
      });
    });
    const after = await markOf(tab.id);
    const stillThere = await inPage(tab.id, refStillThere, refOf(ref)).catch(() => false);
    return { ...sent, pressed: true, pageChanged: before === null || after === null || before !== after, pressedStillThere: stillThere, ...note, ...opened, tab: await afterAction(tab.id) };
  },
  async type(scope, { tabId, ref, text, submit, keep }) {
    const tab = await handsTab(scope, tabId);
    freeOfRun(tab.id);
    if (submit === true) await passPress(scope, tab.id, refOf(ref), "submit", String(text ?? ""));
    let opened = {};
    const before = await markOf(tab.id);
    const field = await inPage(tab.id, describeControl, refOf(ref)).catch(() => null);
    const sent = await recordingRequests(tab.id, async () => {
      opened = await watchingNewTabs(tab.id, () => cloudType({ tabId: tab.id, ref: refOf(ref), text: String(text ?? ""), clear: keep !== true, submit: submit === true }));
    });
    noteTyped(tab.id, clipped(field?.label || field?.text || "", 60), String(text ?? ""));
    const after = await markOf(tab.id);
    return { ...sent, wrote: true, pageChanged: before === null || after === null || before !== after, ...opened, tab: await afterAction(tab.id) };
  },
  async paste(scope, { tabId, ref, submit }) {
    const tab = await handsTab(scope, tabId);
    freeOfRun(tab.id);
    if (submit === true) await passPress(scope, tab.id, refOf(ref), "submit");
    let opened = {};
    const before = await markOf(tab.id);
    const sent = await recordingRequests(tab.id, async () => {
      opened = await watchingNewTabs(tab.id, () => cloudPaste({ tabId: tab.id, ref: refOf(ref), submit: submit === true }));
    });
    const after = await markOf(tab.id);
    return { ...sent, pasted: true, pageChanged: before === null || after === null || before !== after, ...opened, tab: await afterAction(tab.id) };
  },
  async key(scope, { tabId, key }) {
    const tab = await handsTab(scope, tabId);
    freeOfRun(tab.id);
    const name = String(key ?? "");
    // Enter acts on whatever has focus (it sends a form, presses a button). Space, Delete and Backspace do too once focus is not in a field that takes text.
    if (name === "Enter" || (ACTING_KEYS.has(name) && !(await inPage(tab.id, focusTakesText).catch(() => false)))) await passPress({ ...scope, key: name === " " ? "Space" : name }, tab.id, null, "enter");
    if ([...name].length === 1 && (await inPage(tab.id, isSecretField, null))) throw codeError("secret-field", SECRET_REFUSAL);
    let opened = {};
    const before = await markOf(tab.id);
    const sent = await recordingRequests(tab.id, async () => {
      opened = await watchingNewTabs(tab.id, () => pressKey(tab.id, name));
    });
    const after = await markOf(tab.id);
    return { ...sent, pressed: name, pageChanged: before === null || after === null || before !== after, ...opened, tab: await afterAction(tab.id) };
  },
  async scroll(scope, { tabId, direction }) {
    const tab = await handsTab(scope, tabId);
    await wheel(tab.id, direction === "up" ? -650 : 650);
    return { scrolled: direction === "up" ? "up" : "down", tab: await afterAction(tab.id) };
  },
  async open(scope, { url, stepId }) {
    const address = webAddress(url);
    if (!address) throw codeError("invalid-request", "Give a full web address, starting with https://");
    const tab = await chrome.tabs.create({ url: address.href, active: true, ...(Number.isInteger(scope.windowId) ? { windowId: scope.windowId } : {}) });
    // The panel's open_step (a step the owner said OK to): this tab may make that change.
    if (scope.step === true && typeof stepId === "string" && stepId) stepTabs.set(tab.id, stepId);
    // A site call opening a tab (e.g. Meta Ads Manager or Klaviyo API keys): remember under that site tab so okFromSite and defaultTabId cover it.
    if (scope.surface === "site" && Number.isInteger(scope.siteTabId) && scope.origin) await rememberSiteOpened({ id: scope.siteTabId, url: scope.origin }, tab.id);
    await adopt(tab.id);
    await waitForLoad(tab.id, 30000);
    await quietPage(tab.id);
    return { opened: true, tabId: tab.id, tab: await afterAction(tab.id) };
  },
  async go(scope, { tabId, url }) {
    const tab = await handsTab(scope, tabId);
    const where = String(url ?? "");
    if (!["back", "forward", "reload"].includes(where) && !webAddress(where)) throw codeError("invalid-request", "Give a full web address, or the word back, forward or reload.");
    await HANDLERS["tabs.navigate"]({ tabId: tab.id, url: webAddress(where)?.href ?? where });
    await quietPage(tab.id);
    return { went: true, tab: await afterAction(tab.id) };
  },
  async tabs(scope) {
    const tabs = await chrome.tabs.query(Number.isInteger(scope.windowId) ? { windowId: scope.windowId } : { lastFocusedWindow: true });
    const seen = new Set(tabs.map((tab) => tab.id));
    if (scope.surface === "site" && Number.isInteger(scope.siteTabId)) {
      const opened = (await siteOpenedTabs())[String(scope.siteTabId)] ?? [];
      for (const id of opened) {
        if (seen.has(id)) continue;
        const extra = await chrome.tabs.get(id).catch(() => null);
        if (extra) {
          seen.add(extra.id);
          tabs.push(extra);
        }
      }
    }
    return { tabs: tabs.map((tab) => ({ tabId: tab.id, title: clipped(tab.title, 80), address: shortAddress(tab.url ?? tab.pendingUrl) || "one of Chrome's own pages", ...(tab.active ? { inFront: true } : {}) })) };
  },
  async switch(scope, { tabId }) {
    const tab = await handsTab(scope, tabId);
    await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
    await chrome.tabs.update(tab.id, { active: true });
    if (scope.surface === "site" && Number.isInteger(scope.siteTabId) && scope.origin && tab.id !== scope.siteTabId) {
      await rememberSiteOpened({ id: scope.siteTabId, url: scope.origin }, tab.id);
    }
    await quietPage(tab.id);
    return { inFront: true, tab: await afterAction(tab.id) };
  },
  async point(scope, { tabId, ref, reason }) {
    const tab = await handsTab(scope, tabId);
    await inPage(tab.id, markRef, refOf(ref));
    const label = clipped(reason, 80) || "Here";
    await spotlightInTab(tab.id, { selectorHint: "[data-marley-point]", textMatch: "", label, tone: "accent", message: label });
    return { circled: true };
  },
};


// ---------- look-only mode: one pinned tab, reading only ----------
// The owner's switch in the panel ("Look only", kept in chrome.storage.local). While it is on, nothing writes: whatever asks (the call on the panel,
// a call on the site, a highlight, a press), the only thing the hands do is read the one tab the owner pinned, and only while that tab still shows
// the same page. A closed tab, a page that moved on or a missing pin fails closed until the owner pins again, and no remote command runs. Off (the
// default), Marley works the browser with the owner's hands as before.
const READ_ONLY_KEY = "marleyLookOnly";
const readOnlyOn = async () => (await chrome.storage.local.get(READ_ONLY_KEY))[READ_ONLY_KEY] === true;
const pinKey = (raw) => {
  const url = webAddress(raw);
  return url ? url.origin + url.pathname + url.search : "";
};

async function readPin() {
  return (await chrome.storage.session.get("pin")).pin ?? null;
}

async function setPin(pin) {
  await (pin ? chrome.storage.session.set({ pin }) : chrome.storage.session.remove("pin"));
  chrome.runtime.sendMessage({ type: "marley-pin-changed", pin }).catch(() => {});
  return pin;
}

async function breakPin(pin, reason) {
  if (pin && !pin.broken) await setPin({ ...pin, broken: reason });
}

/** The pinned tab, only if it is still the page that was pinned. */
async function pinnedTab() {
  const pin = await readPin();
  if (!pin) throw codeError("no-pin", "Nothing is pinned. The owner pins the tab to read first.");
  if (pin.broken) throw codeError("pin-lost", "The pinned page changed or closed (" + pin.broken + "). The owner pins it again.");
  const tab = await chrome.tabs.get(pin.tabId).catch(() => null);
  if (!tab) {
    await breakPin(pin, "tab closed");
    throw codeError("pin-lost", "The pinned tab is closed. The owner pins it again.");
  }
  const top = await chrome.webNavigation.getFrame({ tabId: tab.id, frameId: 0 });
  if (!top?.documentId || top.documentId !== pin.documentId || pinKey(top.url) !== pin.key || pinKey(tab.url ?? tab.pendingUrl) !== pin.key) {
    await breakPin(pin, "page changed");
    throw codeError("pin-lost", "The pinned tab moved to another page. The owner pins it again.");
  }
  return tab;
}

async function pinActiveTab(windowId) {
  const tab = await activeTabOf(windowId);
  const key = pinKey(tab.url ?? tab.pendingUrl);
  if (!key) throw codeError("not-a-page", "That tab is one of Chrome's own pages. Open a website and pin that.");
  const top = await chrome.webNavigation.getFrame({ tabId: tab.id, frameId: 0 });
  if (!top?.documentId || pinKey(top.url) !== key) throw codeError("pin-lost", "The page is still changing.");
  return setPin({ tabId: tab.id, documentId: top.documentId, windowId: tab.windowId, key, host: new URL(key).host, title: clipped(tab.title ?? "", 90), at: Date.now() });
}

chrome.tabs.onUpdated.addListener(async (tabId, change) => {
  if (!change.url) return;
  const pin = await readPin();
  if (pin && !pin.broken && pin.tabId === tabId && pinKey(change.url) !== pin.key) await breakPin(pin, "page changed");
});
chrome.tabs.onRemoved.addListener(async (tabId) => {
  const pin = await readPin();
  if (pin && !pin.broken && pin.tabId === tabId) await breakPin(pin, "tab closed");
});

/** One step of Marley's hands, answered in words the model on the call can act on. */
async function runHands(scope, method, params) {
  try {
    if (await readOnlyOn()) {
      if (method !== "look") throw codeError("read-only", "This session is read-only: Marley can read the pinned tab and nothing else.");
      params = { tabId: (await pinnedTab()).id };
    }
    const run = HANDS[method];
    if (!run) throw codeError("unknown-method", "No such browser action.");
    if (!(await settings()).enabled) throw codeError("browser-off", "The owner switched off Marley's use of this browser.");
    return { ok: true, ...(await scrub(await run(scope, params && typeof params === "object" ? params : {}))) };
  } catch (error) {
    // A held press is a question, not a failure: what the press does and what to do about it. Only the side panel gets what its card needs.
    // Another press while the hands work in that tab: a typed reason and what to wait for, as the Marley site answers it before asking here.
    if (error?.code === "hands-working") return { ok: false, reason: "hands_working", error: HANDS_WORKING };
    if (error?.code === "ask-first") return { ok: false, pressed: false, askFirst: true, ...(error.held.why ? { why: error.held.why } : {}), next: ASK_FIRST, ...(scope.panel ? { held: error.held } : {}) };
    return { ok: false, error: String(error?.message ?? error) };
  }
}

/** Lets go of every tab, so Chrome's "is being controlled" bar goes away when the call ends. */
async function releaseHands() {
  for (const tabId of [...attached]) await chrome.debugger.detach({ tabId }).catch(() => {});
  attached.clear();
}

/**
 * A press on the Marley site itself, made as a real one: the browser then treats what follows (a connect window, a file picker) as the owner's own
 * click and does not block it. Asked in two steps, because Chrome's "is being controlled" bar moves the page when it first shows: ready, then the press.
 */
async function pressOnSite(sender, message) {
  const tabId = sender.tab?.id;
  if (!Number.isInteger(tabId) || sender.frameId !== 0) return { ok: false };
  try {
    if (await readOnlyOn()) return { ok: false, error: "This session is read-only." };
    if (!(await settings()).enabled) return { ok: false };
    if (message.ready === true) {
      const fresh = !attached.has(tabId);
      await ensureDebugger(tabId);
      if (fresh) await sleep(450);
      return { ok: true };
    }
    const x = Number(message.x);
    const y = Number(message.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return { ok: false };
    await clickAt(tabId, x, y);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) };
  }
}

/** A call on the site ended: let go of its own tab and of the windows it opened. */
async function releaseSite(sender) {
  const tabId = sender.tab?.id;
  const opened = Number.isInteger(tabId) ? ((await siteOpenedTabs())[String(tabId)] ?? []) : [];
  for (const id of [tabId, ...opened]) {
    if (!attached.has(id)) continue;
    await chrome.debugger.detach({ tabId: id }).catch(() => {});
    attached.delete(id);
  }
  return { ok: true };
}

// ---------- the conversation moves from the site into the browser ----------
// The Marley site hands over what was said and what to carry on with. The side panel takes it: a call that was live carries on there at once;
// with no call up, the panel asks before it starts one. Chrome opens a side panel only on the person's own click, so when it is closed and the
// hand-over did not come with one, a small card on the page asks for that click.

function continueCard(carryOn) {
  document.getElementById("marley-continue-card")?.remove();
  const host = document.createElement("div");
  host.id = "marley-continue-card";
  host.setAttribute("data-marley-skip", "");
  host.style.cssText = "position:fixed;right:20px;bottom:20px;z-index:2147483647;";
  const root = host.attachShadow({ mode: "closed" });
  const card = document.createElement("div");
  card.style.cssText = "width:300px;padding:14px 16px;border-radius:14px;background:#121212;color:#f2f2f2;font:13px/1.45 system-ui,-apple-system,sans-serif;box-shadow:0 12px 40px rgba(0,0,0,.35);border:1px solid #2e2e2e;";
  const title = document.createElement("p");
  title.textContent = "Marley is ready in your browser";
  title.style.cssText = "margin:0 0 4px;font-weight:700;font-size:14px;";
  const body = document.createElement("p");
  body.textContent = carryOn || "He carries on beside you, in the side panel.";
  body.style.cssText = "margin:0 0 12px;color:#a8a8a8;";
  const row = document.createElement("div");
  row.style.cssText = "display:flex;gap:8px;";
  const go = document.createElement("button");
  go.type = "button";
  go.textContent = "Continue with Marley";
  go.style.cssText = "flex:1;min-height:34px;border:0;border-radius:999px;background:#e3ff45;color:#121212;font:600 13px system-ui,sans-serif;cursor:pointer;";
  const no = document.createElement("button");
  no.type = "button";
  no.textContent = "Not now";
  no.style.cssText = "min-height:34px;padding:0 12px;border:1px solid #2e2e2e;border-radius:999px;background:transparent;color:#a8a8a8;font:600 13px system-ui,sans-serif;cursor:pointer;";
  go.addEventListener("click", () => {
    chrome.runtime.sendMessage({ type: "marley-continue" });
    host.remove();
  });
  no.addEventListener("click", () => host.remove());
  row.append(go, no);
  card.append(title, body, row);
  root.append(card);
  (document.documentElement ?? document.body)?.append(host);
}

async function takeHandoffFromSite(message, sender) {
  const lines = (Array.isArray(message.lines) ? message.lines : [])
    .filter((item) => item && (item.who === "owner" || item.who === "marley") && typeof item.text === "string")
    .slice(-12)
    .map((item) => ({ who: item.who, text: item.text.slice(0, 320) }));
  const record = {
    at: Date.now(),
    lines,
    callLive: message.callLive === true,
    lang: message.lang === "he" ? "he" : "en",
    stepId: clipped(message.stepId, 120),
    url: webAddress(message.url)?.href ?? "",
    carryOn: clipped(message.carryOn, 300),
    windowId: sender.tab?.windowId ?? null,
  };
  // The side panel must be asked for before anything else is awaited: Chrome only opens it while the person's click still counts.
  const opening = copilotOpen() || !Number.isInteger(record.windowId) ? null : chrome.sidePanel.open({ windowId: record.windowId }).then(() => true, () => false);
  // The page the work carries on in opens right away, whoever picks the conversation up.
  if (record.url) {
    const tab = await chrome.tabs.create({ url: record.url, active: true, ...(Number.isInteger(record.windowId) ? { windowId: record.windowId } : {}) }).catch(() => null);
    if (tab) {
      await adopt(tab.id);
      record.openedTabId = tab.id;
    }
  }
  await chrome.storage.session.set({ handoff: record });
  if (copilotOpen()) {
    chrome.runtime.sendMessage({ type: "marley-handoff-ready" }).catch(() => {});
    return { ok: true, panel: "open" };
  }
  if (opening && (await opening)) return { ok: true, panel: "opening" };
  // The card goes on the page the owner is looking at now: the one just opened, or the site's own.
  const cardTabId = record.openedTabId ?? sender.tab?.id;
  if (Number.isInteger(cardTabId)) {
    void (async () => {
      if (record.openedTabId) await waitForLoad(record.openedTabId, 15000);
      await chrome.scripting.executeScript({ target: { tabId: cardTabId }, func: continueCard, args: [record.carryOn] }).catch(() => {});
    })();
  }
  return { ok: true, panel: "asked" };
}

// The card's button: a click on a page, so Chrome lets the side panel open.
chrome.runtime.onMessage.addListener((message, sender) => {
  if (message?.type !== "marley-continue" || sender.id !== chrome.runtime.id || !Number.isInteger(sender.tab?.windowId)) return false;
  chrome.sidePanel.open({ windowId: sender.tab.windowId }).catch(() => {});
  return false;
});

const COPILOT = {
  async "marley-get-active-tab"({ windowId }) {
    return describeActive(await activeTabOf(windowId));
  },
  async "marley-capture-tab"({ windowId }) {
    return captureActiveTab(windowId);
  },
  // Send to Marley: the owner drags over part of the tab in front; the picture of the tab comes back with that rectangle, which the panel crops.
  async "marley-select-region"({ windowId }) {
    const tab = await activeTabOf(windowId);
    const rect = await runInTab(tab.id, pickRegion);
    if (!rect) throw codeError("cancelled", "Nothing was selected.");
    // The overlay is gone from the page before its picture is taken.
    await new Promise((resolve) => setTimeout(resolve, 150));
    return { ...(await captureActiveTab(windowId)), rect };
  },
  // Send to Marley: the words the owner has selected on the tab in front.
  async "marley-selected-text"({ windowId }) {
    const tab = await activeTabOf(windowId);
    if (await held()) throw codeError("secret-held", "A key is being moved right now; nothing is read from the page until it is pasted.");
    const text = String((await runInTab(tab.id, () => String(getSelection?.() ?? "").trim().slice(0, 6000))) ?? "");
    if (!text) throw codeError("no-selection", "Select some words on the page first.");
    return { text, ...describeActive(tab) };
  },
  async "marley-pin"({ windowId }) {
    return { pin: await pinActiveTab(windowId) };
  },
  async "marley-unpin"() {
    await setPin(null);
    return { pin: null };
  },
  // The owner tapped OK on the side panel's card for one held press: that press, in that tab, may go ahead once.
  async "marley-tapped-ok"({ tabId, ref, action }) {
    if (!Number.isInteger(tabId) || !["click", "submit", "enter"].includes(action)) throw codeError("bad-tap", "Which press?");
    tappedOk.set(tabId, { ref: typeof ref === "string" && ref ? ref : null, action, until: Date.now() + TAPPED_OK_MS });
    return {};
  },
  async "marley-step-done"({ stepId }) {
    for (const [tabId, id] of stepTabs) if (id === stepId) stepTabs.delete(tabId);
    return {};
  },
  async "marley-pin-get"() {
    return { pin: await readPin(), readOnly: await readOnlyOn() };
  },
  async "marley-look-only"({ on }) {
    await chrome.storage.local.set({ [READ_ONLY_KEY]: on === true });
    return { readOnly: await readOnlyOn() };
  },
  async "marley-spotlight"({ windowId, tabId, spec }) {
    if (await readOnlyOn()) throw codeError("read-only", "This session is read-only: nothing is drawn on the page.");
    const target = Number.isInteger(tabId) ? tabId : (await activeTabOf(windowId)).id;
    return spotlightInTab(target, cleanSpotlightSpec(spec));
  },
  async "marley-clear-spotlight"({ windowId, tabId }) {
    if (await readOnlyOn()) return {};
    const target = Number.isInteger(tabId) ? tabId : (await activeTabOf(windowId)).id;
    return clearSpotlightInTab(target);
  },
  // One step of Marley's hands for the panel's call. The answer carries its own ok and error, in words for the model.
  async "marley-browser"({ windowId, method, params, step, ask }) {
    // step: the panel's own open_step for a step the owner said OK to (never set from a tool call's arguments). ask: the panel's server and the
    // call's last lines, for the press check, passed whole (wholePurpose).
    const panelAsk = ask && typeof ask.origin === "string" ? { origin: ask.origin, purpose: wholePurpose(ask.purpose) } : null;
    return { result: await runHands({ ...panelScope(windowId), step: step === true, ask: panelAsk }, String(method ?? ""), params) };
  },
  async "marley-release"() {
    await releaseHands();
    return {};
  },
  // What the site handed over, given once: the panel carries on from it.
  async "marley-handoff-take"() {
    const { handoff } = await chrome.storage.session.get("handoff");
    await chrome.storage.session.remove("handoff");
    return { handoff: handoff && Date.now() - handoff.at < HANDOFF_KEEP_MS ? handoff : null };
  },
  async "open-sidepanel"({ windowId }, sender) {
    const target = Number.isInteger(windowId) ? windowId : (sender.tab?.windowId ?? (await chrome.windows.getLastFocused({ windowTypes: ["normal"] })).id);
    await chrome.sidePanel.open({ windowId: target });
    return {};
  },
};

// Only Marley's own extension pages (side panel, popup) may ask; a web page or content script cannot.
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const handler = COPILOT[message?.type];
  if (!handler || sender.id !== chrome.runtime.id || !(sender.url ?? "").startsWith(EXTENSION_PAGES)) return false;
  handler(message, sender).then(
    (result) => sendResponse({ ok: true, ...result }),
    (error) => sendResponse({ ok: false, error: { code: error.code ?? "browser-error", message: String(error.message ?? error) } }),
  );
  return true;
});

function broadcastActive(tab) {
  rememberPageTab(tab);
  if (!tab?.active) return;
  chrome.runtime.sendMessage({ type: "marley-active-tab", ...describeActive(tab) }).catch(() => {});
}

chrome.tabs.onActivated.addListener(async ({ tabId }) => broadcastActive(await chrome.tabs.get(tabId).catch(() => null)));
chrome.tabs.onUpdated.addListener((_tabId, change, tab) => {
  if (change.status === "complete" || change.url || change.title) broadcastActive(tab);
});

chrome.commands.onCommand.addListener((command, tab) => {
  if (command !== "open-sidepanel") return;
  if (tab?.windowId !== undefined) chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
  else chrome.windows.getLastFocused({ windowTypes: ["normal"] }).then((window) => chrome.sidePanel.open({ windowId: window.id })).catch(() => {});
});

// ---------- lifecycle ----------

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "unpair") {
    cloudDisconnect();
    chrome.storage.local.remove("cloud").then(() => sendResponse({ ok: true }));
    return true;
  }
  if (message?.type !== "getState") return false;
  (async () => {
    const { enabled, bridgeUrl } = await settings();
    const { tabs } = await HANDLERS["tabs.list"]();
    const cloud = await cloudSettings();
    sendResponse({ enabled, bridgeUrl, connected: socket?.readyState === WebSocket.OPEN, lastError, tabs, cloud: cloud ? { origin: cloud.origin, brandName: cloud.brandName, ...cloudState } : { status: "unpaired", error: cloudState.error } });
  })();
  return true;
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes.bridgeUrl) disconnect();
  if (changes.enabled?.newValue === false || (changes.cloud && changes.cloud.newValue?.token !== changes.cloud.oldValue?.token)) cloudDisconnect();
  connect();
  cloudConnect();
});

function wake() {
  connect();
  cloudConnect();
}

chrome.alarms.create("marley-keepalive", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((alarm) => alarm.name === "marley-keepalive" && wake());
chrome.runtime.onStartup.addListener(wake);
chrome.runtime.onInstalled.addListener(wake);
wake();

/** Runs in the page: a crosshair layer the owner drags a rectangle on (Esc or a click without a drag cancels). Answers the rectangle in CSS pixels. */
function pickRegion() {
  return new Promise((resolve) => {
    const layer = document.createElement("div");
    layer.style.cssText = "position:fixed;inset:0;z-index:2147483647;cursor:crosshair;background:rgba(18,18,18,0.18)";
    const box = document.createElement("div");
    box.style.cssText = "position:fixed;border:2px solid #e3ff45;background:rgba(227,255,69,0.12);border-radius:4px;display:none;pointer-events:none";
    const hint = document.createElement("div");
    hint.textContent = "Drag over what to send to Marley · Esc to cancel";
    hint.style.cssText = "position:fixed;top:14px;left:50%;transform:translateX(-50%);padding:6px 12px;border-radius:999px;background:#121212;color:#f2f2f2;font:600 12px system-ui;pointer-events:none";
    layer.append(box, hint);
    (document.documentElement ?? document.body)?.append(layer);
    let start = null;
    const finish = (rect) => {
      layer.remove();
      removeEventListener("keydown", onKey, true);
      requestAnimationFrame(() => requestAnimationFrame(() => resolve(rect)));
    };
    const onKey = (event) => { if (event.key === "Escape") { event.preventDefault(); finish(null); } };
    addEventListener("keydown", onKey, true);
    layer.addEventListener("mousedown", (event) => { event.preventDefault(); start = { x: event.clientX, y: event.clientY }; });
    layer.addEventListener("mousemove", (event) => {
      if (!start) return;
      const x = Math.min(start.x, event.clientX), y = Math.min(start.y, event.clientY);
      Object.assign(box.style, { display: "block", left: x + "px", top: y + "px", width: Math.abs(event.clientX - start.x) + "px", height: Math.abs(event.clientY - start.y) + "px" });
    });
    layer.addEventListener("mouseup", (event) => {
      if (!start) return finish(null);
      const x = Math.min(start.x, event.clientX), y = Math.min(start.y, event.clientY);
      const width = Math.abs(event.clientX - start.x), height = Math.abs(event.clientY - start.y);
      finish(width < 8 || height < 8 ? null : { x, y, width, height, viewWidth: innerWidth, viewHeight: innerHeight });
    });
  });
}
