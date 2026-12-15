// Mouse gestures for the local Marshal bridge (Marshal's "user" backend): real mouse events through chrome.debugger
// (Input.dispatchMouseEvent / Input.dispatchDragEvent) on one tab of the Marley group. No OS pointer moves and it works in a
// background tab. A drag may keep the button down between verbs (drag with hold, then dragMove); the hold is per tab, and it
// is cancelled when the bridge socket closes, when the tab closes and when the tab's debugger detaches. A password or code
// field is never the target of a gesture. Not offered on the Marley cloud path (CLOUD_METHODS does not list these verbs).

/** The verbs this module adds; background.js lists them in its hello, so a bridge knows them at connect. */
export const GESTURE_VERBS = ["hover", "dblclick", "contextmenu", "clickAt", "drag", "dragMove", "dragCancel", "setValue", "pointerAt"];

const DRAG_STEPS = 8;
// How long a press on an HTML drag source waits for Chrome to hand over its drag (Input.dragIntercepted) after the first move.
const DRAG_INTERCEPT_MS = 1500;
const DRAG_STEP_MS = 12;
const SLIDER_KEYS_MAX = 400;
const DRAG_UNTIL_MOVES = 14;
// The width Chrome gives a range input's thumb: a click near the value's spot on the track before the keys finish the job.
const RANGE_THUMB = 16;
const LISTENER_NODES_MAX = 400;
const ROLELESS_MAX = 80;
// Listener types that say what an element without a role answers to (read with DOMDebugger.getEventListeners).
const LISTENER_GESTURES = {
  click: "click", mouseup: "click", pointerup: "click",
  dblclick: "dblclick", contextmenu: "contextmenu",
  mouseenter: "hover", mouseover: "hover", pointerenter: "hover", pointerover: "hover",
  mousedown: "drag", pointerdown: "drag", touchstart: "drag", dragstart: "drag",
};

/** The gesture names a page reader may already give an element, as the verbs here call them. */
const PAGE_GESTURES = { hover: "hover", dblclick: "dblclick", double_click: "dblclick", contextmenu: "contextmenu", right_click: "contextmenu", drag: "drag" };

/** tabId -> the held drag: where the button is down, and Chrome's drag data when it intercepted an HTML drag. */
const holds = new Map();
/** tabId -> where the last gesture left the mouse (viewport CSS pixels). */
const pointers = new Map();
/** tabId -> how many gesture calls are keeping the tab drawing (see whileDrawing). */
const drawing = new Map();

chrome.tabs.onRemoved.addListener((tabId) => {
  holds.delete(tabId);
  pointers.delete(tabId);
  drawing.delete(tabId);
});
chrome.debugger.onDetach.addListener((source) => {
  if (typeof source.tabId === "number") holds.delete(source.tabId);
});

// ---------- page functions (serialized with toString(): nothing from outside themselves) ----------

/** Both ends of a drag by ref: the held element centred in view, the target scrolled the least into view, then both centres. */
export function dragEnds(fromRef, toRef) {
  const get = (ref) => {
    const element = window.__marley?.byRef.get(ref)?.deref();
    if (!element || !element.isConnected) throw new Error("stale-ref: " + ref + " is not on the page any more; take a new snapshot");
    return element;
  };
  const from = get(fromRef);
  const to = get(toRef);
  from.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  to.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
  const centre = (element) => {
    const rect = element.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  };
  return { from: centre(from), to: centre(to) };
}

/** A slider's numbers and box: a range input (min, max, step, value) or a role=slider (aria-value*). */
export function sliderOfRef(ref) {
  const element = window.__marley?.byRef.get(ref)?.deref();
  if (!element || !element.isConnected) throw new Error("stale-ref: " + ref + " is not on the page any more; take a new snapshot");
  const num = (value, fallback) => {
    const n = parseFloat(value);
    return Number.isFinite(n) ? n : fallback;
  };
  const native = element.tagName === "INPUT" && element.type === "range";
  if (!native && element.getAttribute("role") !== "slider") return { error: "not-a-slider" };
  const rect = element.getBoundingClientRect();
  const box = [rect.left, rect.top, rect.width, rect.height];
  return native
    ? { native, min: num(element.min, 0), max: num(element.max, 100), step: element.step === "any" ? 0 : num(element.step, 1), now: num(element.value, 0), box }
    : { native, min: num(element.getAttribute("aria-valuemin"), 0), max: num(element.getAttribute("aria-valuemax"), 100), step: 0, now: num(element.getAttribute("aria-valuenow"), NaN), box };
}

/** The slider's value now (null when it shows none). */
export function sliderNowOfRef(ref) {
  const element = window.__marley?.byRef.get(ref)?.deref();
  if (!element || !element.isConnected) return null;
  const n = parseFloat(element.tagName === "INPUT" ? element.value : element.getAttribute("aria-valuenow"));
  return Number.isFinite(n) ? n : null;
}

/** Whether pressing the element starts an HTML drag: it or an ancestor is draggable (draggable="true", or a link or image). */
export function startsHtmlDrag(ref) {
  for (let node = window.__marley?.byRef.get(ref)?.deref() ?? null; node; node = node.parentElement) {
    if (node.draggable === true) return true;
  }
  return false;
}

export function focusRef(ref) {
  const element = window.__marley?.byRef.get(ref)?.deref();
  if (!element || !element.isConnected) return false;
  element.focus();
  return true;
}

/**
 * What snapshotPage leaves out for gestures, from the same ref table (window.__marley):
 *   - for a listed control, the gestures it listens for besides a click (a row link with a right-click menu);
 *   - elements with no role that the page answers to (a div with a click listener, a draggable card, a menu that opens on
 *     hover, a canvas), role "generic" (or the media tag), each with its gestures: from the listener types handed over in
 *     window.__marleyHints (DOMDebugger.getEventListeners, just before), its own on* handlers, draggable="true", and a pointer
 *     or grab cursor that starts on the element. A wrapper that only clicks and holds a listed control is left out, and at most
 *     maxRoleless are listed;
 *   - for each slider ref given, its numeric range.
 */
export function gestureRows(sliderRefs, maxRoleless) {
  const state = (window.__marley ??= { next: 1, byElement: new WeakMap(), byRef: new Map() });
  const hints = window.__marleyHints instanceof Map ? window.__marleyHints : null;
  try { delete window.__marleyHints; } catch { window.__marleyHints = undefined; }
  const selector = [
    "a[href]", "button", "input", "select", "textarea", "summary", "label[for]",
    "[role=button]", "[role=link]", "[role=checkbox]", "[role=radio]", "[role=tab]", "[role=menuitem]",
    "[role=menuitemcheckbox]", "[role=menuitemradio]", "[role=option]", "[role=switch]", "[role=combobox]",
    "[role=textbox]", "[role=searchbox]", "[role=slider]", "[role=treeitem]",
    "[contenteditable='']", "[contenteditable='true']", "[tabindex]:not([tabindex='-1'])", "[onclick]",
  ].join(",");
  // The snapshot's shape rule for keys (snapshotPage): a long, random-looking word never comes back.
  const entropy = (word) => {
    const counts = new Map();
    for (const char of word) counts.set(char, (counts.get(char) ?? 0) + 1);
    let bits = 0;
    for (const count of counts.values()) bits -= (count / word.length) * Math.log2(count / word.length);
    return bits;
  };
  const looksSecret = (word) => word.length >= 20 && /[0-9]/.test(word) && /[A-Za-z]/.test(word) && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(word) && entropy(word) >= 3.8;
  const mask = (text) => String(text).replace(/[A-Za-z0-9_-]{20,}/g, (word) => (looksSecret(word) ? "(hidden secret)" : word));
  const clean = (text, max = 100) => mask(String(text ?? "").replace(/\s+/g, " ").trim()).slice(0, max);
  const own = (element) => {
    const out = new Set((hints && hints.get(element)) || []);
    if (element.onclick) out.add("click");
    if (element.ondblclick) out.add("dblclick");
    if (element.oncontextmenu) out.add("contextmenu");
    if (element.onmouseenter || element.onmouseover || element.onpointerenter || element.onpointerover) out.add("hover");
    if (element.onmousedown || element.onpointerdown || element.ontouchstart || element.ondragstart || element.getAttribute("draggable") === "true") out.add("drag");
    return out;
  };
  const cursorOf = (element) => {
    try { return element && element.nodeType === 1 ? getComputedStyle(element).cursor : ""; } catch { return ""; }
  };
  const visible = (element) => {
    const style = getComputedStyle(element);
    return style.visibility !== "hidden" && style.display !== "none" && Number(style.opacity) !== 0;
  };
  const refOf = (element) => {
    let ref = state.byElement.get(element);
    if (!ref) {
      ref = "e" + state.next++;
      state.byElement.set(element, ref);
    }
    state.byRef.set(ref, new WeakRef(element));
    return ref;
  };
  const MEDIA = ["CANVAS", "IMG", "SVG", "VIDEO"];
  const SKIP = ["HTML", "HEAD", "BODY", "SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "META", "LINK", "TITLE", "BR", "OPTION", "OPTGROUP"];
  const standard = {};
  const roleless = [];
  let scanned = 0;
  const walk = (root) => {
    for (const element of root.querySelectorAll("*")) {
      if (roleless.length >= maxRoleless || ++scanned > 6000) return;
      if (element.shadowRoot) walk(element.shadowRoot);
      if (SKIP.includes(element.tagName.toUpperCase())) continue;
      const found = own(element);
      if (element.matches(selector)) {
        found.delete("click");
        const ref = state.byElement.get(element);
        if (found.size && ref) standard[ref] = [...found];
        continue;
      }
      if (!found.size) {
        const cursor = cursorOf(element);
        if ((cursor === "pointer" || cursor === "grab") && cursorOf(element.parentElement) !== cursor) found.add(cursor === "grab" ? "drag" : "click");
      }
      if (!found.size || !visible(element)) continue;
      const media = MEDIA.includes(element.tagName.toUpperCase());
      if (found.size === 1 && found.has("click") && !media && element.querySelector(selector)) continue;
      const rect = element.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      if (!media && rect.width * rect.height > 0.6 * innerWidth * innerHeight) continue;
      const tag = element.tagName.toLowerCase();
      roleless.push({
        ref: refOf(element),
        role: media ? tag : "generic",
        name: clean(element.getAttribute("aria-label") || element.innerText || element.getAttribute("title") || element.getAttribute("alt")) || (media ? tag : "generic"),
        tag,
        inViewport: rect.bottom > 0 && rect.right > 0 && rect.top < innerHeight && rect.left < innerWidth,
        x: Math.round(rect.left), y: Math.round(rect.top), w: Math.round(rect.width), h: Math.round(rect.height),
        gestures: [...found],
      });
    }
  };
  walk(document);
  const num = (value, fallback) => {
    const n = parseFloat(value);
    return Number.isFinite(n) ? n : fallback;
  };
  const ranges = {};
  for (const ref of sliderRefs) {
    const element = state.byRef.get(ref)?.deref();
    if (!element) continue;
    ranges[ref] = element.tagName === "INPUT"
      ? { min: num(element.min, 0), max: num(element.max, 100), step: element.step === "any" ? 0 : num(element.step, 1), now: num(element.value, 0) }
      : { min: num(element.getAttribute("aria-valuemin"), 0), max: num(element.getAttribute("aria-valuemax"), 100), step: 0, now: num(element.getAttribute("aria-valuenow"), 0) };
  }
  return { standard, roleless, ranges };
}

// ---------- the verbs ----------

/**
 * The gesture verbs over background.js's own helpers: cdp (a debugger command on the tab), marleyTab (the tab must be in the
 * Marley group), inPage (a page function), locateRef (scrolls an element into view and gives its centre), isSecretField,
 * pressKey, sleep and codeError.
 */
export function createGestures({ cdp, marleyTab, inPage, locateRef, isSecretField, pressKey, sleep, codeError }) {
  const mouse = async (tabId, type, at, extra = {}) => {
    await cdp(tabId, "Input.dispatchMouseEvent", { type, x: at.x, y: at.y, ...extra });
    pointers.set(tabId, { x: at.x, y: at.y });
  };
  const viewportOf = async (tabId) => {
    const metrics = await cdp(tabId, "Page.getLayoutMetrics");
    const view = metrics.cssVisualViewport ?? metrics.visualViewport;
    return { width: view.clientWidth, height: view.clientHeight };
  };
  const inside = (point, view) => point.x >= 0 && point.y >= 0 && point.x <= view.width && point.y <= view.height;
  const isRef = (ref) => typeof ref === "string" && /^e[0-9]{1,6}$/.test(ref);
  const notSecret = async (tabId, ref) => {
    if (await inPage(tabId, isSecretField, ref)) throw codeError("secret-field", "That is a password or code field of the person; they use it themselves.");
  };
  const notHeld = (tabId) => {
    if (holds.has(tabId)) throw codeError("drag-held", "A drag holds the mouse button; finish it with dragMove (release: true) or dragCancel.");
  };
  /** A gesture's element: in the Marley group, nothing held, a real ref, never a secret field; scrolled into view. */
  const element = async (tabId, ref) => {
    await marleyTab(tabId);
    notHeld(tabId);
    if (!isRef(ref)) throw codeError("invalid-request", "needs the ref of an element from the snapshot");
    await notSecret(tabId, ref);
    return inPage(tabId, locateRef, ref);
  };
  const where = async (tabId) => {
    const tab = await chrome.tabs.get(tabId);
    return { url: tab.url, loading: tab.status === "loading" };
  };

  function dragIntercepted(tabId, ms) {
    let listener = null;
    let timer = null;
    const stop = () => {
      clearTimeout(timer);
      if (listener) chrome.debugger.onEvent.removeListener(listener);
      listener = null;
    };
    const promise = new Promise((resolve) => {
      listener = (source, method, params) => {
        if (source.tabId !== tabId || method !== "Input.dragIntercepted") return;
        stop();
        resolve(params?.data ?? null);
      };
      chrome.debugger.onEvent.addListener(listener);
      timer = setTimeout(() => {
        stop();
        resolve(null);
      }, ms);
    });
    return { promise, cancel: stop };
  }

  /** Moves with the button held, in small steps (an HTML drag Chrome intercepted moves as drag events). */
  async function moveHeld(tabId, from, to, steps) {
    for (let index = 1; index <= steps; index += 1) {
      const at = { x: from.x + ((to.x - from.x) * index) / steps, y: from.y + ((to.y - from.y) * index) / steps };
      const held = holds.get(tabId);
      if (held?.data) await cdp(tabId, "Input.dispatchDragEvent", { type: "dragOver", ...at, data: held.data });
      else await mouse(tabId, "mouseMoved", at, { button: "left", buttons: 1 });
      if (held) holds.set(tabId, { ...held, ...at });
      pointers.set(tabId, at);
      await sleep(DRAG_STEP_MS);
    }
  }

  /** Lets go of the tab's held drag where it is: a drop, or a cancel. False when nothing was held. */
  async function releaseHeld(tabId, cancel) {
    const held = holds.get(tabId);
    if (!held) return false;
    holds.delete(tabId);
    const at = { x: held.x, y: held.y };
    if (held.data) await cdp(tabId, "Input.dispatchDragEvent", { type: cancel ? "dragCancel" : "drop", ...at, data: held.data });
    await mouse(tabId, "mouseReleased", at, { button: "left", buttons: 0, clickCount: 1 });
    return true;
  }

  async function cancelHold(tabId) {
    if (!holds.has(tabId)) return false;
    await releaseHeld(tabId, true).catch(() => holds.delete(tabId));
    return true;
  }

  /** Hands the page what each element listens for (window.__marleyHints) for gestureRows. An extra signal: failures pass. */
  async function listenerHints(tabId) {
    const group = "marley-hints";
    try {
      const doc = await cdp(tabId, "Runtime.evaluate", { expression: "document", returnByValue: false, objectGroup: group });
      const objectId = doc?.result?.objectId;
      if (!objectId) return;
      const found = await cdp(tabId, "DOMDebugger.getEventListeners", { objectId, depth: -1, pierce: true });
      const byNode = new Map();
      for (const listener of found?.listeners ?? []) {
        const gesture = LISTENER_GESTURES[listener.type];
        if (!gesture || typeof listener.backendNodeId !== "number") continue;
        if (!byNode.has(listener.backendNodeId) && byNode.size >= LISTENER_NODES_MAX) continue;
        const kinds = byNode.get(listener.backendNodeId) ?? new Set();
        kinds.add(gesture);
        byNode.set(listener.backendNodeId, kinds);
      }
      if (!byNode.size) return;
      const entries = [...byNode.entries()];
      const resolved = await Promise.all(
        entries.map(([backendNodeId]) => cdp(tabId, "DOM.resolveNode", { backendNodeId, objectGroup: group }).then((answer) => answer?.object?.objectId).catch(() => undefined)),
      );
      const kept = entries.flatMap(([, kinds], index) => (resolved[index] ? [{ id: resolved[index], kinds: [...kinds] }] : []));
      if (!kept.length) return;
      await cdp(tabId, "Runtime.callFunctionOn", {
        objectId,
        functionDeclaration: "function(kinds, ...nodes) { const m = new Map(); nodes.forEach((n, i) => { if (n && n.nodeType === 1) m.set(n, kinds[i]); }); window.__marleyHints = m; return m.size; }",
        arguments: [{ value: kept.map((entry) => entry.kinds) }, ...kept.map((entry) => ({ objectId: entry.id }))],
        returnByValue: true,
      });
    } catch {
      // the snapshot goes on with the on* handlers and the cursor
    } finally {
      await cdp(tabId, "Runtime.releaseObjectGroup", { objectGroup: group }).catch(() => {});
    }
  }

  /** snapshotPage's answer with gestures and ranges added and the roleless rows listed (snapshot with gestures: true). */
  async function withGestures(tabId, page, maxElements) {
    await listenerHints(tabId);
    const extra = await inPage(tabId, gestureRows, page.elements.filter((item) => item.role === "slider").map((item) => item.ref), ROLELESS_MAX);
    const listed = page.elements.map((item) => {
      // A page reader that already names gestures (the panel line's snapshotPage) says double_click and right_click; a drop target is no verb.
      const own = (Array.isArray(item.gestures) ? item.gestures : []).map((name) => PAGE_GESTURES[name]).filter(Boolean);
      const gestures = [...new Set([...own, ...(extra.standard[item.ref] ?? [])])];
      const { gestures: _named, ...rest } = item;
      return {
        ...rest,
        ...(gestures.length ? { gestures } : {}),
        ...(extra.ranges[item.ref] ? { range: extra.ranges[item.ref] } : {}),
      };
    });
    const known = new Set(listed.map((item) => item.ref));
    const all = [...listed, ...extra.roleless.filter((item) => !known.has(item.ref))];
    all.sort((a, b) => Number(b.inViewport) - Number(a.inViewport));
    const elements = all.slice(0, maxElements);
    return { ...page, elements, elementsTruncated: Boolean(page.elementsTruncated) || all.length > elements.length, gestures: true };
  }

  /**
   * Drags a slider's thumb along its track until it reads target: press where its value is now, jump to where the range puts
   * target, then halve what is left (up to DRAG_UNTIL_MOVES moves), release. For a slider that answers the pointer only.
   */
  async function dragUntil(tabId, ref, target, read) {
    const info = await inPage(tabId, sliderOfRef, ref);
    if (info.error) return read();
    const [bx, by, bw, bh] = info.box;
    const inset = info.native ? RANGE_THUMB / 2 : 0;
    const left = bx + inset;
    const width = Math.max(bw - 2 * inset, 1);
    const span = Math.max(info.max - info.min, 1e-9);
    const spot = (number) => left + Math.min(1, Math.max(0, (number - info.min) / span)) * width;
    const y = by + bh / 2;
    let x = spot(Number.isFinite(info.now) ? info.now : info.min);
    let low = left;
    let high = left + width;
    await mouse(tabId, "mouseMoved", { x, y });
    await mouse(tabId, "mousePressed", { x, y }, { button: "left", buttons: 1, clickCount: 1 });
    holds.set(tabId, { x, y });
    try {
      x = spot(target);
      for (let move = 0; move < DRAG_UNTIL_MOVES; move += 1) {
        await mouse(tabId, "mouseMoved", { x, y }, { button: "left", buttons: 1 });
        holds.set(tabId, { x, y });
        const now = await read();
        if (!Number.isFinite(now) || Math.abs(now - target) <= span / 1000) break;
        if (now < target) low = x;
        else high = x;
        x = (low + high) / 2;
      }
    } finally {
      holds.delete(tabId);
      await mouse(tabId, "mouseReleased", { x, y }, { button: "left", buttons: 0, clickCount: 1 });
    }
    return read();
  }

  const handlers = {
    async hover({ tabId, ref }) {
      const at = await element(tabId, ref);
      // From just beside it, so a pointer already resting there still enters it.
      await mouse(tabId, "mouseMoved", { x: at.x - 3, y: at.y - 3 });
      await mouse(tabId, "mouseMoved", at);
      await sleep(100);
      return { ok: true, x: Math.round(at.x), y: Math.round(at.y) };
    },

    async dblclick({ tabId, ref }) {
      const at = await element(tabId, ref);
      await mouse(tabId, "mouseMoved", at);
      for (const clickCount of [1, 2]) {
        await mouse(tabId, "mousePressed", at, { button: "left", buttons: 1, clickCount });
        await mouse(tabId, "mouseReleased", at, { button: "left", buttons: 0, clickCount });
      }
      await sleep(150);
      return { ok: true, x: Math.round(at.x), y: Math.round(at.y), ...(await where(tabId)) };
    },

    async contextmenu({ tabId, ref }) {
      const at = await element(tabId, ref);
      await mouse(tabId, "mouseMoved", at);
      await mouse(tabId, "mousePressed", at, { button: "right", buttons: 2, clickCount: 1 });
      await mouse(tabId, "mouseReleased", at, { button: "right", buttons: 0, clickCount: 1 });
      await sleep(100);
      return { ok: true, x: Math.round(at.x), y: Math.round(at.y) };
    },

    async clickAt({ tabId, x, y }) {
      await marleyTab(tabId);
      notHeld(tabId);
      if (!Number.isFinite(x) || !Number.isFinite(y)) throw codeError("invalid-request", "clickAt needs x and y");
      const at = { x, y };
      if (!inside(at, await viewportOf(tabId))) throw codeError("point-outside", "(" + Math.round(x) + ", " + Math.round(y) + ") is outside the viewport");
      await mouse(tabId, "mouseMoved", at);
      await mouse(tabId, "mousePressed", at, { button: "left", buttons: 1, clickCount: 1 });
      await mouse(tabId, "mouseReleased", at, { button: "left", buttons: 0, clickCount: 1 });
      await sleep(150);
      return { ok: true, ...(await where(tabId)) };
    },

    // Press on the element, move to the target with the button down, release (or keep holding: hold). An HTML drag (draggable,
    // dragstart) is intercepted (Input.setInterceptDrags) and finished with drag events: a page never gets a native drag from
    // synthetic mouse moves.
    async drag({ tabId, ref, to, hold = false }) {
      let from = await element(tabId, ref);
      let dest;
      if (to && isRef(to.ref)) {
        await notSecret(tabId, to.ref);
        ({ from, to: dest } = await inPage(tabId, dragEnds, ref, to.ref));
      } else if (to && Number.isFinite(to.x) && Number.isFinite(to.y)) dest = { x: to.x, y: to.y };
      else throw codeError("invalid-request", "drag needs to: {ref} or {x, y}");
      const view = await viewportOf(tabId);
      if (!inside(dest, view) || !inside(from, view)) throw codeError("point-outside", "the element or the drop point is outside the viewport");
      // An HTML drag source: Chrome turns the first moves into a drag of its own, which synthetic mouse moves never finish,
      // so it is intercepted and played as drag events. Decided from the page, not a clock: on such a source the press waits
      // for Chrome's drag data (up to DRAG_INTERCEPT_MS); on any other element it does not wait at all.
      const htmlDrag = await inPage(tabId, startsHtmlDrag, ref);
      if (htmlDrag) await cdp(tabId, "Input.setInterceptDrags", { enabled: true }).catch(() => {});
      const intercepted = htmlDrag ? dragIntercepted(tabId, DRAG_INTERCEPT_MS) : { promise: Promise.resolve(null), cancel: () => {} };
      try {
        await mouse(tabId, "mouseMoved", from);
        await mouse(tabId, "mousePressed", from, { button: "left", buttons: 1, clickCount: 1 });
        holds.set(tabId, { x: from.x, y: from.y });
        // A first short move starts the page's drag (or Chrome's HTML drag, intercepted).
        const nudge = { x: from.x + Math.sign(dest.x - from.x || 1) * 6, y: from.y + Math.sign(dest.y - from.y) * 6 };
        await moveHeld(tabId, from, nudge, 2);
        const data = await intercepted.promise;
        if (data) {
          holds.set(tabId, { ...holds.get(tabId), data });
          await cdp(tabId, "Input.dispatchDragEvent", { type: "dragEnter", ...nudge, data });
        } else intercepted.cancel();
        await moveHeld(tabId, nudge, dest, DRAG_STEPS);
      } catch (error) {
        await releaseHeld(tabId, false).catch(() => holds.delete(tabId));
        throw error;
      } finally {
        intercepted.cancel();
        if (htmlDrag) await cdp(tabId, "Input.setInterceptDrags", { enabled: false }).catch(() => {});
      }
      if (hold) {
        const held = holds.get(tabId);
        return { ok: true, held: { x: Math.round(held.x), y: Math.round(held.y) } };
      }
      await releaseHeld(tabId, false);
      await sleep(150);
      return { ok: true, ...(await where(tabId)) };
    },

    async dragMove({ tabId, x, y, release = false }) {
      await marleyTab(tabId);
      const held = holds.get(tabId);
      if (!held) throw codeError("no-drag", "No drag holds the mouse button.");
      if (!Number.isFinite(x) || !Number.isFinite(y)) throw codeError("invalid-request", "dragMove needs x and y");
      const view = await viewportOf(tabId);
      const to = { x: Math.min(Math.max(x, 0), view.width), y: Math.min(Math.max(y, 0), view.height) };
      const steps = Math.max(2, Math.min(DRAG_STEPS, Math.ceil(Math.hypot(to.x - held.x, to.y - held.y) / 20)));
      await moveHeld(tabId, { x: held.x, y: held.y }, to, steps);
      if (!release) return { ok: true, held: { x: Math.round(to.x), y: Math.round(to.y) } };
      await releaseHeld(tabId, false);
      await sleep(150);
      return { ok: true, ...(await where(tabId)) };
    },

    async dragCancel({ tabId }) {
      return { ok: true, released: await cancelHold(tabId) };
    },

    // A slider set as a person would with the keyboard: focus it, then the arrow keys until it reads the value. A range input far
    // from the value is first clicked near the value's spot on its track, so the keys only finish the job. A slider the keys do
    // not move is dragged along its track until it reads the value (dragUntil).
    async setValue({ tabId, ref, value }) {
      await element(tabId, ref);
      if (!Number.isFinite(value)) throw codeError("invalid-request", "setValue needs a number");
      const info = await inPage(tabId, sliderOfRef, ref);
      if (info.error) throw codeError("not-a-slider", "The element is not a range input or role=slider.");
      const target = Math.min(Math.max(value, info.min), info.max);
      const span = info.max - info.min;
      const tolerance = info.step > 0 ? info.step / 2 : span / 1000;
      const read = async () => {
        const now = await inPage(tabId, sliderNowOfRef, ref);
        return typeof now === "number" ? now : NaN;
      };
      let now = info.now;
      if (info.native && span > 0 && info.step > 0 && Math.abs(target - now) / info.step > 20) {
        const [bx, by, bw, bh] = info.box;
        const track = Math.max(bw - RANGE_THUMB, 1);
        const at = { x: bx + RANGE_THUMB / 2 + ((target - info.min) / span) * track, y: by + bh / 2 };
        await mouse(tabId, "mouseMoved", at);
        await mouse(tabId, "mousePressed", at, { button: "left", buttons: 1, clickCount: 1 });
        await mouse(tabId, "mouseReleased", at, { button: "left", buttons: 0, clickCount: 1 });
        now = await read();
      }
      if (!(await inPage(tabId, focusRef, ref))) throw codeError("stale-ref", ref + " is not on the page any more; take a new snapshot");
      let previousGap = Infinity;
      for (let presses = 0; presses < SLIDER_KEYS_MAX; presses += 1) {
        if (!Number.isFinite(now)) break;
        const gap = target - now;
        if (Math.abs(gap) <= tolerance) break;
        // Passed the value (a slider whose step is unknown): stop on whichever side is closer.
        if (Number.isFinite(previousGap) && Math.sign(gap) !== Math.sign(previousGap)) {
          if (Math.abs(previousGap) < Math.abs(gap)) await pressKey(tabId, gap > 0 ? "ArrowRight" : "ArrowLeft");
          break;
        }
        previousGap = gap;
        await pressKey(tabId, gap > 0 ? "ArrowRight" : "ArrowLeft");
        const next = await read();
        if (next === now) break;
        now = next;
      }
      const reached = (number) => Number.isFinite(number) && Math.abs(number - target) <= Math.max(tolerance, span / 100);
      now = await read();
      if (!reached(now) && span > 0) now = await whileDrawing(tabId, () => dragUntil(tabId, ref, target, read));
      if (!reached(now)) throw codeError("slider-not-set", "It reads " + now + " after the keys and a drag, not " + target + ".");
      return { ok: true, now };
    },

    async pointerAt({ tabId }) {
      await marleyTab(tabId);
      const at = pointers.get(tabId);
      return { x: at ? Math.round(at.x) : null, y: at ? Math.round(at.y) : null, held: holds.has(tabId) };
    },
  };

  // A background tab draws no frames, and Chrome then holds each mouse move made with the button down until a one-second
  // timeout (measured in Chrome for Testing: 4.4 s for one drag, 1 s per move). A screencast nobody reads keeps the tab
  // drawing for the length of the call: the same drag took 0.38 s. The page is shown nowhere, but it does notice: a background
  // tab reports document.visibilityState "hidden" until the first screencast, then "visible" with one visibilitychange, and it
  // stayed "visible" between a held drag and its dragMove (Chrome for Testing, tests/fixtures/gestures/dnd-html.html). A page
  // that pauses or resumes work on visibility sees the tab become visible.
  async function whileDrawing(tabId, work) {
    const count = drawing.get(tabId) ?? 0;
    drawing.set(tabId, count + 1);
    if (count === 0) await cdp(tabId, "Page.startScreencast", { format: "jpeg", quality: 1, maxWidth: 32, maxHeight: 32 }).catch(() => {});
    try {
      return await work();
    } finally {
      const left = (drawing.get(tabId) ?? 1) - 1;
      if (left > 0) drawing.set(tabId, left);
      else {
        drawing.delete(tabId);
        await cdp(tabId, "Page.stopScreencast").catch(() => {});
      }
    }
  }
  for (const verb of ["drag", "dragMove"]) {
    const run = handlers[verb];
    handlers[verb] = async (params = {}) => {
      // The tab is checked before anything is started on it.
      await marleyTab(params.tabId);
      return whileDrawing(params.tabId, () => run(params));
    };
  }

  return {
    handlers,
    withGestures,
    whileDrawing,
    /** Every held drag let go (the bridge socket closed: nobody is left to finish it). */
    async cancelAll() {
      for (const tabId of [...holds.keys()]) await cancelHold(tabId);
    },
  };
}
