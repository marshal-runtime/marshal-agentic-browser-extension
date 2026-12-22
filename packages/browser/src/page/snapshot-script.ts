/**
 * Lifted from packages/automation-extension/src/snapshot-script.ts (e23e966), with three changes for @marshal/browser:
 *   a. A secret field (password input, or an autocomplete token for a password, one-time code or card number) is
 *      reported with `secret: true` and its value hidden instead of being dropped, so the step engine's own guard
 *      (engine/offers.ts) is what keeps it out of every offer, and a test can prove that guard.
 *   b. Every row carries `tag`, `type` and, for a link, its absolute `href`: the typed signals the needs-owner
 *      guard reads (engine/guards.ts).
 *   c. MARKER_SCRIPT is not lifted: the step engine takes a full snapshot every step.
 *   d. A control inside a form carries the absolute `formAction` its form sends to, for the form guard
 *      (engine/guards.ts `formNeedsOwner`).
 *   e. Elements with no role the page still answers to (a div with a click listener, a draggable card, a row with a
 *      right-click menu, a canvas) are listed too, role "generic", with `gestures`: what they listen for. The signals are
 *      typed: the listener types the tab read with CDP DOMDebugger.getEventListeners just before (`window.__mjevHints`,
 *      chrome/tab.ts), the element's own on* handlers, `draggable="true"`, and a pointer or grab cursor that starts on the
 *      element (not inherited). A wrapper that only clicks and holds a real control is left out (the control is listed),
 *      and at most ROLELESS_MAX of them are listed, so a page of clickable divs cannot flood the list.
 *   f. A range input or role=slider is a "slider" with its numeric `range` (min, max, step, now).
 *
 * The original header follows.
 *
 * TypeScript port of Browser Use's jev-ultrafast `snapshot.js`
 * (/tmp/jev-ultrafast/jev_ultrafast/snapshot.js, MIT - see README.md).
 *
 * Differences from the upstream script, both required by this host's
 * execution contract (browser_execute_script wraps the given `script`
 * string as the BODY of `(async () => { const args = [...]; <script> })()`
 * - see packages/extension/src/adapters/chrome-adapter.ts's
 * `executeScript`, ~line 1452 - so the script must end in a `return`, not
 * an expression):
 *   1. Wrapped as a script BODY (uses `return`) rather than an IIFE
 *      expression, to match executeScript's evaluation contract.
 *   2. Every interactive element is stamped with a `data-mjev-id="<id>"`
 *      attribute so the executor can act on it via the stable CSS selector
 *      `[data-mjev-id="<id>"]` (browser_click / browser_type /
 *      browser_select), instead of upstream's synthetic CDP node ids that
 *      only make sense inside the same Python process's element cache.
 *   3. Text/action budgets (6000 chars, 250 in-viewport elements, plus up
 *      to 60 offscreen ones) are unchanged in spirit from upstream, kept to
 *      bound Jev's per-request payload. Budgets are global across every
 *      root in the composed tree, not per-root.
 *   4. Adds `where` (3x3 region), `box`, `near` (nearest preceding visible
 *      text), `focused`, and `offscreen` fields not present upstream, used
 *      for confidence-gating criteria (see decide.ts) and offscreen targets.
 *   5. Pierces open shadow roots and same-origin iframes (see
 *      snapshot-walk.ts): elements discovered inside a pierced root get a
 *      hierarchical `node` path ("sh:<hostId>/<id>", "if:<iframeId>/<id>",
 *      nesting allowed) instead of a bare id, and `source: 'dom'`.
 *      DomAdapter.act() resolves that path back to the element (see
 *      buildDeepActionScript in snapshot-walk.ts) since a plain top-document
 *      CSS selector cannot reach across a shadow/iframe boundary.
 */
import {
  DEEP_ACTIVE_SCRIPT,
  FINGERPRINT_SCRIPT,
  FOCUS_FINGERPRINT_SCRIPT,
  ROOT_WALK_SCRIPT,
} from './snapshot-walk.js';

export const SNAPSHOT_SCRIPT = `
if (!document.body) { return { url: location.href, title: document.title, w: innerWidth, h: innerHeight, text: '', scroll: { y: scrollY, height: 0 }, actions: [], marker: [], omittedActions: 0 }; }
const safe = e => !['file', 'hidden'].includes(e.type);
const secretTokens = ['current-password', 'new-password', 'one-time-code', 'cc-number', 'cc-csc', 'cc-exp'];
const isSecret = e => e.type === 'password' ||
  String(e.getAttribute('autocomplete') || '').toLowerCase().split(/\\s+/).some(t => secretTokens.includes(t));
// Where the control's form sends its data: a submit button's own formaction wins, then the form's action, then the
// document (a form without one posts back to its page). Read from the attributes: \`form.action\` is shadowed by a
// field named "action". A method="dialog" form sends nothing anywhere.
const formActionOf = e => {
  const form = e.form || (e.closest && e.closest('form'));
  if (!form || String(form.getAttribute('method') || '').toLowerCase() === 'dialog') return undefined;
  const own = e.hasAttribute && e.hasAttribute('formaction') ? e.getAttribute('formaction') : null;
  try { return new URL(own ?? form.getAttribute('action') ?? '', form.ownerDocument.baseURI).href.slice(0, 500); }
  catch { return 'about:invalid'; }
};
const visible = e => !e.closest('[aria-hidden="true"],[inert]') &&
  e.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
// A styled checkbox keeps the real input see-through over the drawing the person sees: it is there to be pressed.
const isTick = e => e.tagName === 'INPUT' && ['checkbox', 'radio'].includes(e.type);
const drawn = e => isTick(e) && getComputedStyle(e).opacity === '0' && !!e.parentElement && visible(e.parentElement) &&
  e.checkVisibility({ checkVisibilityCSS: true });
// Such a checkbox often has no label of its own: the row it sits in says what it ticks.
const rowText = e => {
  const row = e.closest('li,tr,[role="row"],[role="listitem"]');
  return row ? String(row.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 100) : '';
};
const name = (e, seen = new Set()) => {
  if (!e || seen.has(e)) return '';
  seen.add(e);
  const referenced = (e.getAttribute('aria-labelledby') || '').split(/\\s+/)
    .map(id => name(document.getElementById(id), seen)).filter(Boolean).join(' ');
  return referenced || e.getAttribute('aria-label') ||
    [...(e.labels || [])].map(l => name(l, seen)).filter(Boolean).join(' ') ||
    (['button', 'submit', 'reset'].includes(e.type) ? e.value : '') || e.getAttribute('alt') ||
    (e.tagName === 'INPUT' ? '' : [...e.childNodes].map(n => n.nodeType === 3 ? n.textContent :
      n.nodeType === 1 && n.getAttribute('aria-hidden') !== 'true' ? name(n, seen) : '').join(' ').trim()) ||
    e.getAttribute('title') || e.getAttribute('placeholder') || (isTick(e) ? rowText(e) : '') || '';
};
const roles = ['button', 'link', 'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'menuitemradio',
  'option', 'gridcell', 'combobox', 'textbox', 'searchbox', 'spinbutton', 'slider'];
const selector = 'a[href],button,input,textarea,select,summary,[contenteditable="true"],' +
  roles.map(role => '[role="' + role + '"]').join(',');
const role = e => {
  const explicit = e.getAttribute('role');
  if (roles.includes(explicit)) return explicit;
  if (e.tagName === 'BUTTON' || e.tagName === 'SUMMARY') return 'button';
  if (e.tagName === 'A') return 'link';
  if (e.tagName === 'SELECT') return 'combobox';
  if (e.tagName === 'TEXTAREA' || e.isContentEditable) return 'textbox';
  if (e.tagName === 'INPUT') {
    if (['checkbox', 'radio'].includes(e.type)) return e.type;
    if (['button', 'submit', 'reset', 'image'].includes(e.type)) return 'button';
    if (e.type === 'search') return 'searchbox';
    if (e.type === 'number') return 'spinbutton';
    if (e.type === 'range') return 'slider';
    // A password field is listed (flagged secret, value hidden) so the engine can see it and never offer it.
    if (['text', 'email', 'url', 'tel', 'password'].includes(e.type)) return 'textbox';
  }
  return null;
};
// An element scrolled out of a scrolling or clipping box (a list's lower rows) is hidden though its box lies in the
// viewport: it counts as offscreen, so it is neither marked on the screenshot nor offered as visible.
const clippedOut = (e, r) => {
  let a = e.parentElement;
  for (let depth = 0; a && depth < 12; depth++, a = a.parentElement) {
    if (a === document.body || a === document.documentElement) break;
    const st = getComputedStyle(a);
    if (st.overflowX === 'visible' && st.overflowY === 'visible') continue;
    const ar = a.getBoundingClientRect();
    if (r.bottom <= ar.top || r.top >= ar.bottom || r.right <= ar.left || r.left >= ar.right) return true;
  }
  return false;
};
const regionOf = (x, y) => {
  const col = x < innerWidth / 3 ? 0 : x < (2 * innerWidth) / 3 ? 1 : 2;
  const row = y < innerHeight / 3 ? 0 : y < (2 * innerHeight) / 3 ? 1 : 2;
  const cols = ['left', '', 'right'], rows = ['top', '', 'bottom'];
  const parts = [rows[row], cols[col]].filter(Boolean);
  return parts.length ? parts.join('-') : 'center';
};
const isHeadingish = e => /^(H[1-6]|LEGEND|CAPTION)$/.test(e.tagName) || e.getAttribute('role') === 'heading' ||
  (e.className && String(e.className).toLowerCase().match(/title|heading|header|name/));
const nearText = e => {
  let node = e.previousElementSibling, hops = 0;
  while (node && hops < 8) {
    if (visible(node) && !node.matches(selector) && !node.querySelector(selector)) {
      const t = (node.innerText || node.textContent || '').trim().replace(/\\s+/g, ' ');
      if (t) return t.slice(0, 60);
    }
    node = node.previousElementSibling;
    hops++;
  }
  let ancestor = e.parentElement, depth = 0;
  while (ancestor && depth < 5) {
    const heading = [...ancestor.children].find(c => c !== e && isHeadingish(c) && visible(c));
    if (heading) {
      const t = (heading.innerText || heading.textContent || '').trim().replace(/\\s+/g, ' ');
      if (t) return t.slice(0, 60);
    }
    ancestor = ancestor.parentElement;
    depth++;
  }
  return undefined;
};
${ROOT_WALK_SCRIPT}
${DEEP_ACTIVE_SCRIPT}
${FINGERPRINT_SCRIPT}
${FOCUS_FINGERPRINT_SCRIPT}
const focusedField = () => {
  const e = __mjevDeepActive(document);
  if (!e || e === document.body) return null;
  const rname = role(e);
  const editable = e.isContentEditable || ['textbox', 'searchbox', 'spinbutton', 'combobox'].includes(rname);
  if (!editable) return null;
  return {
    ...(rname ? { role: rname } : {}),
    label: name(e) || rname || '',
    ...('value' in e && !isSecret(e) ? { value: String(e.value) } : {}),
    ...(e.getAttribute && e.getAttribute('placeholder') ? { placeholder: e.getAttribute('placeholder') } : {}),
  };
};
window.__mjevNext = window.__mjevNext || 1;
const focusedEl = __mjevDeepActive(document);
let focusedNodeId = null;
const onscreenEls = [];
const offscreenEls = [];
const roots = __mjevCollectRoots(document, 0, 0, '', 0);
for (const { root, offsetX, offsetY, pathPrefix } of roots) {
  for (const e of root.querySelectorAll(selector)) {
    if (!safe(e) || !(visible(e) || drawn(e)) || e.matches(':disabled') || e.closest('[aria-disabled="true"]')) continue;
    const r = e.getBoundingClientRect(), x = offsetX + r.x + r.width / 2, y = offsetY + r.y + r.height / 2, rname = role(e);
    if (!rname || r.width <= 0 || r.height <= 0) continue;
    const inViewport = x >= 0 && y >= 0 && x < innerWidth && y < innerHeight && !clippedOut(e, r);
    // No global visitation cap: the walk always covers the whole composed
    // tree, so onscreen elements after a long scroll are never starved by
    // offscreen elements earlier in DOM order. Bucketed here in walk order;
    // the 250/60 caps are applied per bucket below, after the full walk.
    (inViewport ? onscreenEls : offscreenEls).push({ e, rname, r, offsetX, offsetY, pathPrefix, x, y });
  }
}
// e. Elements without a role that the page answers to (see the header).
const hintMap = window.__mjevHints instanceof Map ? window.__mjevHints : null;
try { delete window.__mjevHints; } catch (err) { window.__mjevHints = undefined; }
const ownHints = e => {
  const out = new Set((hintMap && hintMap.get(e)) || []);
  if (e.onclick) out.add('click');
  if (e.ondblclick) out.add('dblclick');
  if (e.oncontextmenu) out.add('contextmenu');
  if (e.onmouseenter || e.onmouseover || e.onpointerenter || e.onpointerover) out.add('hover');
  if (e.onmousedown || e.onpointerdown || e.ontouchstart || e.ondragstart || e.getAttribute('draggable') === 'true') out.add('drag');
  return out;
};
const cursorOf = e => { try { return e && e.nodeType === 1 ? getComputedStyle(e).cursor : ''; } catch (err) { return ''; } };
const MEDIA = ['CANVAS', 'IMG', 'SVG', 'VIDEO'];
const SKIP_TAGS = ['HTML', 'HEAD', 'BODY', 'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'META', 'LINK', 'TITLE', 'BR', 'OPTION', 'OPTGROUP'];
const ROLELESS_MAX = 80, SCAN_MAX = 6000;
const rolelessLabel = e => String(e.getAttribute('aria-label') || e.innerText || e.getAttribute('title') ||
  e.getAttribute('alt') || '').replace(/\\s+/g, ' ').trim().slice(0, 100);
const standardHints = new Map();
let roleless = 0, scanned = 0;
for (const { root, offsetX, offsetY, pathPrefix } of roots) {
  if (roleless >= ROLELESS_MAX || scanned >= SCAN_MAX) break;
  for (const e of root.querySelectorAll('*')) {
    if (roleless >= ROLELESS_MAX || ++scanned > SCAN_MAX) break;
    if (SKIP_TAGS.includes(e.tagName.toUpperCase())) continue;
    const hints = ownHints(e);
    if (e.matches(selector)) {
      // A real control keeps its role; what else it listens for rides along (a row link that opens a menu on right-click).
      hints.delete('click');
      if (hints.size) standardHints.set(e, [...hints]);
      continue;
    }
    if (!hints.size) {
      const cursor = cursorOf(e);
      if ((cursor === 'pointer' || cursor === 'grab') && cursorOf(e.parentElement) !== cursor)
        hints.add(cursor === 'grab' ? 'drag' : 'click');
    }
    if (!hints.size || !visible(e)) continue;
    const media = MEDIA.includes(e.tagName.toUpperCase());
    // A wrapper that only clicks and holds a real control: the control is the thing to use.
    if (hints.size === 1 && hints.has('click') && !media && e.querySelector(selector)) continue;
    const r = e.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) continue;
    if (!media && r.width * r.height > 0.6 * innerWidth * innerHeight) continue;
    const x = offsetX + r.x + r.width / 2, y = offsetY + r.y + r.height / 2;
    const inViewport = x >= 0 && y >= 0 && x < innerWidth && y < innerHeight && !clippedOut(e, r);
    const rname = media ? e.tagName.toLowerCase() : 'generic';
    (inViewport ? onscreenEls : offscreenEls).push({ e, rname, r, offsetX, offsetY, pathPrefix, x, y,
      label: rolelessLabel(e) || rname, gestures: [...hints] });
    roleless++;
  }
}
const omittedActions = Math.max(0, onscreenEls.length - 250);
const onscreenKept = onscreenEls.slice(0, 250);
const offscreenKept = offscreenEls.slice(0, 60);
// Same two-bucket projection MARKER_SCRIPT builds (onscreen first, capped
// at 250, then offscreen, capped at 60) - must stay byte-identical on an
// unchanged page (see snapshot-walk.ts FINGERPRINT_SCRIPT).
const fingerprints = onscreenKept.map(({ e, rname }) => __mjevFingerprint(e, rname, false))
  .concat(offscreenKept.map(({ e, rname }) => __mjevFingerprint(e, rname, true)));
function buildActionRows(item, offscreen, bucket) {
  const { e, rname, r, offsetX, offsetY, pathPrefix, x, y } = item;
  const gestures = item.gestures || standardHints.get(e);
  const num = (v, d) => { const n = parseFloat(v); return Number.isFinite(n) ? n : d; };
  const range = rname !== 'slider' ? undefined : e.tagName === 'INPUT'
    ? { min: num(e.min, 0), max: num(e.max, 100), step: e.step === 'any' ? 0 : num(e.step, 1), now: num(e.value, 0) }
    : { min: num(e.getAttribute('aria-valuemin'), 0), max: num(e.getAttribute('aria-valuemax'), 100), step: 0,
        now: num(e.getAttribute('aria-valuenow'), 0) };
  const localId = __mjevStamp(e);
  const nodeId = pathPrefix + localId;
  if (e === focusedEl) focusedNodeId = nodeId;
  const box = [Math.round(offsetX + r.x), Math.round(offsetY + r.y), Math.round(r.width), Math.round(r.height)];
  const near = nearText(e);
  const secret = isSecret(e);
  const formAction = formActionOf(e);
  const base = { node: nodeId, role: rname, label: item.label || name(e) || rname, box, ...(near ? { near } : {}),
    ...(gestures && gestures.length ? { gestures } : {}), ...(range ? { range } : {}),
    ...(pathPrefix ? { source: 'dom' } : {}), tag: e.tagName.toLowerCase(), type: String(e.type || '').toLowerCase(),
    ...(e.tagName === 'A' && e.href ? { href: String(e.href).slice(0, 500) } : {}), ...(secret ? { secret: true } : {}),
    ...(formAction ? { formAction } : {}) };
  if (offscreen) {
    base.offscreen = true;
    base.where = y < 0 ? 'above' : y >= innerHeight ? 'below' : regionOf(x, y);
  } else {
    base.where = regionOf(x, y);
  }
  for (const key of ['checked', 'selected', 'expanded']) {
    const value = e.getAttribute('aria-' + key);
    if (value !== null) base[key] = value;
  }
  if (['checkbox', 'radio'].includes(e.type)) base.checked = String(e.checked);
  if (e.tagName === 'SELECT') {
    for (const o of e.options) if (!o.selected && !o.disabled && !o.closest('optgroup[disabled]'))
      bucket.push({ ...base, kind: 'select', value: o.value,
        current_value: [...e.selectedOptions].map(so => so.label).join(', '), label: base.label + ' → ' + o.label });
  } else {
    const editable = !e.readOnly && e.getAttribute('aria-readonly') !== 'true' &&
      (['textbox', 'searchbox', 'spinbutton'].includes(rname) ||
        (rname === 'combobox' && ['INPUT', 'TEXTAREA'].includes(e.tagName)));
    const value = secret ? '(hidden)' : 'value' in e ? String(e.value) :
      e.isContentEditable || rname === 'combobox' ? e.innerText.trim() : '';
    bucket.push({ ...base, kind: editable ? 'fill' : 'click', value });
    if (editable) bucket.push({ ...base, kind: 'click', value, label: 'Open ' + base.label });
  }
}
const onscreen = [];
const offscreenActions = [];
for (const item of onscreenKept) buildActionRows(item, false, onscreen);
for (const item of offscreenKept) buildActionRows(item, true, offscreenActions);
const words = [];
const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
const range = document.createRange();
let node, length = 0;
while ((node = walker.nextNode()) && length < 6000) {
  const value = node.textContent.trim(), parent = node.parentElement;
  if (!value || !parent || parent.closest('script,style,noscript,template') || !visible(parent)) continue;
  range.selectNodeContents(node);
  const r = range.getBoundingClientRect();
  if (r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth) {
    words.push(value);
    length += value.length;
  }
}
const text = words.join('\\n').slice(0, 6000);
const height = document.documentElement.scrollHeight;
const actions = onscreen.concat(offscreenActions);
const focused = focusedField();
// A focused editable field can be submitted by pressing Enter, as an
// alternative to finding and clicking a separate Search/Submit button (see
// browser-actions.ts's 'submit' case). Only offered when the focused
// element was itself stamped during the walk above (top-document or a
// pierced shadow/iframe root; see snapshot-walk.ts's buildDeepActionScript).
if (focused && focusedNodeId !== null) {
  actions.push({ node: focusedNodeId, kind: 'submit', label: 'Press Enter in ' + focused.label, id: 'submit' });
}
// The marker's focused entry uses the SAME reduced [label, value] projection
// MARKER_SCRIPT does (__mjevFocusMarker), not the richer \`focused\` object
// above (which keeps role/placeholder for the planner) - the two MUST stay
// byte-identical on an unchanged page or the freshness check spuriously
// reports "changed" whenever any field is focused (see FOCUS_FINGERPRINT_SCRIPT).
const marker = [location.href, scrollX, scrollY, innerWidth, innerHeight, document.title, text, JSON.stringify(fingerprints), JSON.stringify(__mjevFocusMarker(document))];
if (scrollY + innerHeight < height - 2) actions.push({ node: null, kind: 'scroll', label: 'Scroll down', delta: 560, id: 'scroll_down' });
if (scrollY > 0) actions.push({ node: null, kind: 'scroll', label: 'Scroll up', delta: -560, id: 'scroll_up' });
actions.push({ node: null, kind: 'wait', label: 'Wait for the page to update', id: 'wait' });
return { url: location.href, title: document.title, w: innerWidth, h: innerHeight, text,
  scroll: { y: scrollY, height }, actions, marker, omittedActions, focused };
`;
