// Functions evaluated inside the page through the debugger (Runtime.evaluate).
// Each one is serialized with toString(), so it must not use anything outside itself.

export function snapshotPage(maxText, maxElements) {
  const state = (window.__marley ??= { next: 1, byElement: new WeakMap(), byRef: new Map() });
  const selector = [
    "a[href]", "button", "input", "select", "textarea", "summary", "label[for]",
    "[role=button]", "[role=link]", "[role=checkbox]", "[role=radio]", "[role=tab]", "[role=menuitem]",
    "[role=menuitemcheckbox]", "[role=menuitemradio]", "[role=option]", "[role=switch]", "[role=combobox]",
    "[role=textbox]", "[role=searchbox]", "[role=slider]", "[role=treeitem]",
    "[contenteditable='']", "[contenteditable='true']", "[tabindex]:not([tabindex='-1'])", "[onclick]",
  ].join(",");
  // A key or token never comes back in a snapshot: a long, random-looking word is replaced by a marker (a shape rule, not a list of words).
  // The same rule lives in maskSecretShapes, blurSecrets and readFocused: each page function is serialized on its own.
  const entropy = (word) => {
    const counts = new Map();
    for (const char of word) counts.set(char, (counts.get(char) ?? 0) + 1);
    let bits = 0;
    for (const count of counts.values()) bits -= (count / word.length) * Math.log2(count / word.length);
    return bits;
  };
  const looksSecret = (word) => word.length >= 20 && /[0-9]/.test(word) && /[A-Za-z]/.test(word) && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(word) && entropy(word) >= 3.8;
  const mask = (text) => String(text).replace(/[A-Za-z0-9_-]{20,}/g, (word) => (looksSecret(word) ? "(hidden secret)" : word));
  const clean = (text, max = 120) => mask(String(text ?? "").replace(/\s+/g, " ").trim()).slice(0, max);
  const found = [];
  const seen = new Set();
  const walk = (root) => {
    for (const element of root.querySelectorAll(selector)) {
      if (!seen.has(element)) {
        seen.add(element);
        found.push(element);
      }
    }
    for (const element of root.querySelectorAll("*")) if (element.shadowRoot) walk(element.shadowRoot);
  };
  walk(document);
  // What a press reaches that no role names: the outermost element that shows a pointing hand, and the page's own drag sources and drop targets
  // (the attributes and handler properties the page set on them). A capped scan, so a huge page costs a few milliseconds more, never seconds.
  const pointing = new Set();
  let scanned = 0;
  for (const element of document.body ? document.body.querySelectorAll("*") : []) {
    if (++scanned > 5000) break;
    if (seen.has(element)) continue;
    const drop = Boolean(element.ondrop || element.ondragover || element.hasAttribute("aria-dropeffect") || element.hasAttribute("dropzone"));
    const drag = element.getAttribute("draggable") === "true" || element.hasAttribute("aria-grabbed");
    const points = !drop && !drag && getComputedStyle(element).cursor === "pointer" && !(element.parentElement && getComputedStyle(element.parentElement).cursor === "pointer");
    if (!drop && !drag && !points) continue;
    if (points) pointing.add(element);
    seen.add(element);
    found.push(element);
  }
  /** What else the hands can do with it besides a click, from what the page itself set on it. */
  const gesturesOf = (element) => {
    const gestures = [];
    const popup = element.getAttribute("aria-haspopup");
    if (popup && popup !== "false") gestures.push("hover");
    if (element.ondblclick) gestures.push("double_click");
    if (element.oncontextmenu) gestures.push("right_click");
    if (element.getAttribute("draggable") === "true" || element.hasAttribute("aria-grabbed")) gestures.push("drag");
    if (element.ondrop || element.ondragover || element.hasAttribute("aria-dropeffect") || element.hasAttribute("dropzone")) gestures.push("drop");
    return gestures;
  };

  const implicitRole = (element) => {
    const tag = element.tagName.toLowerCase();
    if (tag === "a") return "link";
    if (tag === "button" || tag === "summary") return "button";
    if (tag === "select") return "combobox";
    if (tag === "textarea") return "textbox";
    if (tag === "label") return "label";
    if (tag === "input") {
      const type = (element.type || "text").toLowerCase();
      if (["button", "submit", "reset", "image"].includes(type)) return "button";
      if (type === "checkbox" || type === "radio") return type;
      if (type === "range") return "slider";
      return "textbox";
    }
    if (element.isContentEditable) return "textbox";
    return "generic";
  };
  const nameOf = (element) => {
    const aria = element.getAttribute("aria-label");
    if (aria) return clean(aria);
    const labelledBy = element.getAttribute("aria-labelledby");
    if (labelledBy) {
      const text = labelledBy.split(/\s+/).map((id) => document.getElementById(id)?.innerText ?? "").join(" ");
      if (clean(text)) return clean(text);
    }
    if (element.labels?.length) {
      const text = [...element.labels].map((label) => label.innerText).join(" ");
      if (clean(text)) return clean(text);
    }
    const text = element.innerText || element.getAttribute("placeholder") || element.getAttribute("title") || element.getAttribute("alt");
    if (clean(text)) return clean(text);
    if (element.tagName === "INPUT" && ["button", "submit", "reset"].includes(element.type)) return clean(element.value);
    return clean(element.getAttribute("name") || element.id);
  };

  const viewport = { width: window.innerWidth, height: window.innerHeight };
  const items = [];
  for (const element of found) {
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    const style = getComputedStyle(element);
    if (style.visibility === "hidden" || style.display === "none" || Number(style.opacity) === 0) continue;
    let ref = state.byElement.get(element);
    if (!ref) {
      ref = `e${state.next++}`;
      state.byElement.set(element, ref);
    }
    state.byRef.set(ref, new WeakRef(element));
    const tag = element.tagName.toLowerCase();
    const role = element.getAttribute("role") || implicitRole(element);
    const item = {
      ref,
      role: role === "generic" && pointing.has(element) ? "clickable" : role,
      name: nameOf(element),
      tag,
      inViewport: rect.bottom > 0 && rect.right > 0 && rect.top < viewport.height && rect.left < viewport.width,
      x: Math.round(rect.left), y: Math.round(rect.top), w: Math.round(rect.width), h: Math.round(rect.height),
    };
    if (tag === "input" || tag === "textarea" || tag === "select") {
      const type = (element.type || "").toLowerCase();
      if (type) item.type = type;
      if (type === "checkbox" || type === "radio") item.checked = element.checked;
      else {
        // The same rule as isSecretField (inlined: each page function runs on its own): a code the owner typed never comes back in a snapshot.
        const labels = [...(element.labels ?? [])].map((label) => label.innerText).join(" ");
        const words = `${element.name ?? ""} ${element.id ?? ""} ${element.getAttribute("aria-label") ?? ""} ${element.placeholder ?? ""} ${labels}`.toLowerCase();
        const secret = type === "password" || /one-time-code|current-password|new-password/.test((element.getAttribute("autocomplete") ?? "").toLowerCase())
          || (tag === "input" && /passw|passcode|\botp\b|2fa|mfa|totp|\bpin\b|(^|[\s_-])code\b|verification|security code|recovery|one.?time|approvals?_code/.test(words));
        item.value = secret || state.pasted?.has(element) ? (element.value ? "(hidden)" : "") : clean(element.value, 300);
      }
      if (element.placeholder) item.placeholder = clean(element.placeholder);
    }
    if (element.disabled || element.getAttribute("aria-disabled") === "true") item.disabled = true;
    if (tag === "a") item.href = element.href;
    const expanded = element.getAttribute("aria-expanded");
    if (expanded) item.expanded = expanded === "true";
    const gestures = gesturesOf(element);
    if (gestures.length) item.gestures = gestures;
    items.push(item);
  }
  items.sort((a, b) => Number(b.inViewport) - Number(a.inViewport));
  const elements = items.slice(0, maxElements);

  // The page's own main region (a mail's open message, an article) comes first: a long navigation ahead of it in page order (Gmail's labels and lists)
  // would otherwise fill the text before the message starts.
  const whole = document.body?.innerText ?? "";
  const main = [...document.querySelectorAll("[role=main], main")].find((element) => (element.innerText ?? "").trim().length > 40);
  const lead = main ? main.innerText : "";
  const ordered = lead ? lead + "\n\n" + whole.replace(lead, "") : whole;
  const fullText = mask(ordered.replace(/\n{3,}/g, "\n\n").trim());
  return {
    url: location.href,
    title: document.title,
    viewport,
    scroll: { x: Math.round(scrollX), y: Math.round(scrollY), height: document.documentElement?.scrollHeight ?? document.body?.scrollHeight ?? 0 },
    text: fullText.slice(0, maxText),
    textTruncated: fullText.length > maxText,
    elements,
    elementsTruncated: items.length > elements.length,
  };
}

export function locateRef(ref) {
  const element = window.__marley?.byRef.get(ref)?.deref();
  if (!element || !element.isConnected) {
    throw new Error(`stale-ref: ${ref} is not on the page any more; take a new snapshot`);
  }
  let rect = element.getBoundingClientRect();
  if (rect.top < 0 || rect.bottom > innerHeight || rect.left < 0 || rect.right > innerWidth) {
    element.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    rect = element.getBoundingClientRect();
  }
  const x = rect.left + rect.width / 2;
  const y = rect.top + rect.height / 2;
  const top = document.elementFromPoint(x, y);
  const covered = Boolean(top && top !== element && !element.contains(top) && !top.contains(element));
  return { x, y, covered, coveredBy: covered ? `${top.tagName.toLowerCase()}${top.id ? `#${top.id}` : ""}` : undefined };
}

export function selectFocusedContent() {
  let element = document.activeElement;
  while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
  if (!element) return false;
  if (typeof element.select === "function" && (element.tagName === "INPUT" || element.tagName === "TEXTAREA")) {
    element.select();
    return true;
  }
  if (element.isContentEditable) {
    const range = document.createRange();
    range.selectNodeContents(element);
    const selection = getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    return true;
  }
  return false;
}

export function readFocused() {
  let element = document.activeElement;
  while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
  if (!element || element === document.body) return { focused: null };
  const type = (element.type || "").toLowerCase();
  const value = element.isContentEditable ? element.innerText : element.value;
  // Same shape rule as snapshotPage: a key that was pasted or typed never comes back.
  const entropy = (word) => {
    const counts = new Map();
    for (const char of word) counts.set(char, (counts.get(char) ?? 0) + 1);
    let bits = 0;
    for (const count of counts.values()) bits -= (count / word.length) * Math.log2(count / word.length);
    return bits;
  };
  const looksSecret = (word) => word.length >= 20 && /[0-9]/.test(word) && /[A-Za-z]/.test(word) && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(word) && entropy(word) >= 3.8;
  const mask = (text) => String(text).replace(/[A-Za-z0-9_-]{20,}/g, (word) => (looksSecret(word) ? "(hidden secret)" : word));
  const pasted = window.__marley?.pasted?.has(element);
  return {
    focused: element.tagName.toLowerCase(),
    value: type === "password" || pasted ? (value ? "(hidden)" : "") : mask(String(value ?? "").slice(0, 300)),
  };
}

export function pageHasText(text) {
  return (document.body?.innerText ?? "").includes(text);
}

/**
 * Whether the element of `ref` (or, with no ref, the focused element, through shadow roots) is a field for a secret: a password, a one-time,
 * 2-step, verification or recovery code, a PIN. A best-effort check by type, autocomplete and the words naming the field; the cloud path runs it
 * on the focused element after its click too, so a label or an overlay that moves focus onto such a field is caught.
 */
/** Whether focus is inside an embedded frame (through shadow roots): the secret-field check cannot see that frame's field. */
export function focusInFrame() {
  let element = document.activeElement;
  while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
  return element?.tagName === "IFRAME" || element?.tagName === "FRAME";
}

/** Whether pressing the element of `ref` only follows a link (an <a href> that is not itself a button, a switch or a field): going somewhere, not changing anything. */
export function pressNavigates(ref) {
  const element = window.__marley?.byRef.get(ref)?.deref();
  const link = element?.closest?.("a[href]");
  if (!link || /^javascript:/i.test(link.getAttribute("href") ?? "")) return false;
  return !element.closest("button, input, select, textarea, [role=button], [role=switch], [role=checkbox], [role=menuitem], [role=option], [role=tab]");
}

/**
 * Plain facts about the element of `ref` (with no ref, the focused element, through shadow roots) for the press check: the server judges from them
 * whether pressing it changes something in the owner's account. Never a field's typed value; for a list, the option it shows.
 */
export function describeControl(ref) {
  let element = ref ? window.__marley?.byRef.get(ref)?.deref() : document.activeElement;
  while (!ref && element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
  if (!element || !element.isConnected) return null;
  const words = (node, max) => String(node?.innerText ?? node?.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, max);
  const attr = (node, name) => node?.getAttribute?.(name) ?? "";
  const around = element.closest("[role=dialog], [role=menu], [role=listbox], [role=toolbar], [role=tablist], dialog, form, header, nav");
  // The row, card or group it sits in: the smallest thing around it that says more than the control itself, so the judge can tell which item a "Save"
  // or a "Pause" belongs to. A whole page of text says nothing about one control and is left out; so is a long random-looking word (a key the page
  // shows), by the same shape rule as snapshotPage.
  const own = words(element, 400).length;
  let near = "";
  for (let outer = element.parentElement, hops = 0; outer && hops < 8 && !near; outer = outer.parentElement, hops += 1) {
    const all = words(outer, 1300);
    if (all.length > 1200) break;
    if (all.length >= own + 20) near = all.slice(0, 240);
  }
  const bits = (word) => {
    const counts = new Map();
    for (const char of word) counts.set(char, (counts.get(char) ?? 0) + 1);
    let sum = 0;
    for (const count of counts.values()) sum -= (count / word.length) * Math.log2(count / word.length);
    return sum;
  };
  near = near.replace(/[A-Za-z0-9_-]{20,}/g, (word) => (/[0-9]/.test(word) && /[A-Za-z]/.test(word) && bits(word) >= 3.8 ? "(hidden secret)" : word));
  const facts = {
    tag: element.tagName.toLowerCase(),
    role: attr(element, "role"),
    type: attr(element, "type"),
    label: attr(element, "aria-label") || words(element.labels?.[0], 120) || attr(element, "title") || attr(element, "placeholder"),
    text: element.tagName === "INPUT" || element.tagName === "TEXTAREA" ? "" : words(element, 160),
    shows: element.tagName === "SELECT" ? words(element.selectedOptions?.[0], 120) : "",
    expanded: attr(element, "aria-expanded"),
    popup: attr(element, "aria-haspopup"),
    state: attr(element, "aria-checked") || attr(element, "aria-pressed") || attr(element, "aria-selected"),
    inside: around ? (attr(around, "role") || around.tagName.toLowerCase()) + (attr(around, "aria-label") ? ": " + attr(around, "aria-label").slice(0, 80) : "") : "",
    near,
  };
  return Object.fromEntries(Object.entries(facts).filter(([, value]) => value));
}

/** Whether focus is in a field that takes typed text (through shadow roots): a key pressed there writes or erases a character, it does not act on a control. */
export function focusTakesText() {
  let element = document.activeElement;
  while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
  if (!element) return false;
  if (element.isContentEditable || element.tagName === "TEXTAREA") return true;
  return element.tagName === "INPUT" && !["button", "submit", "reset", "checkbox", "radio", "range", "file", "image", "color"].includes((element.getAttribute("type") ?? "text").toLowerCase());
}

export function isSecretField(ref) {
  let element = ref ? window.__marley?.byRef.get(ref)?.deref() : document.activeElement;
  while (!ref && element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
  if (element?.tagName === "LABEL" && element.control) element = element.control;
  if (!element || element.tagName !== "INPUT") return false;
  const type = (element.getAttribute("type") ?? "").toLowerCase();
  const autocomplete = (element.getAttribute("autocomplete") ?? "").toLowerCase();
  const labels = [...(element.labels ?? [])].map((label) => label.innerText).join(" ");
  const words = `${element.name ?? ""} ${element.id ?? ""} ${element.getAttribute("aria-label") ?? ""} ${element.placeholder ?? ""} ${labels}`.toLowerCase();
  return type === "password" || /one-time-code|current-password|new-password/.test(autocomplete)
    || /passw|passcode|\botp\b|2fa|mfa|totp|\bpin\b|(^|[\s_-])code\b|verification|security code|recovery|one.?time|approvals?_code/.test(words);
}

/**
 * The text of the element of `ref`, for secret.copy: a key the page shows (in a field or as text) is read inside the extension and held there; it is
 * returned to the extension's own code only, and the extension never sends it on. Refused for a password or code field (the owner's own secrets),
 * and for anything that is not one single word of 8 to 512 characters (a paragraph, an address, a name).
 */
export function readSecretSource(ref) {
  const element = window.__marley?.byRef.get(ref)?.deref();
  if (!element || !element.isConnected) throw new Error(`stale-ref: ${ref} is not on the page any more; take a new snapshot`);
  const target = element.tagName === "LABEL" && element.control ? element.control : element;
  if (target.tagName === "INPUT") {
    const type = (target.getAttribute("type") ?? "").toLowerCase();
    const autocomplete = (target.getAttribute("autocomplete") ?? "").toLowerCase();
    const labels = [...(target.labels ?? [])].map((label) => label.innerText).join(" ");
    const words = `${target.name ?? ""} ${target.id ?? ""} ${target.getAttribute("aria-label") ?? ""} ${target.placeholder ?? ""} ${labels}`.toLowerCase();
    const owners = type === "password" || /one-time-code|current-password|new-password/.test(autocomplete)
      || /passw|passcode|\botp\b|2fa|mfa|totp|\bpin\b|(^|[\s_-])code\b|verification|security code|recovery|one.?time|approvals?_code/.test(words);
    if (owners) return { error: "secret-field" };
  }
  const raw = target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" ? target.value : target.innerText ?? target.textContent;
  const value = String(raw ?? "").trim();
  if (!/^\S{8,512}$/.test(value)) return { error: "not-a-key", chars: value.length };
  return { value };
}

/** Puts a held key into the field of `ref` the way typing would (native setter, input and change events), and remembers the field so no snapshot shows it. */
export function pasteSecret(ref, value) {
  const element = window.__marley?.byRef.get(ref)?.deref();
  if (!element || !element.isConnected) throw new Error(`stale-ref: ${ref} is not on the page any more; take a new snapshot`);
  const tag = element.tagName;
  const type = (element.getAttribute("type") ?? "text").toLowerCase();
  const fillable = tag === "TEXTAREA" || (tag === "INPUT" && ["text", "password", "search", "url", "tel", "email", ""].includes(type));
  if (!fillable) return { error: "not-a-text-field" };
  if (element.disabled || element.readOnly) return { error: "field-not-editable" };
  element.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  const rect = element.getBoundingClientRect();
  const top = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
  if (top && top !== element && !element.contains(top) && !top.contains(element)) return { error: "covered", coveredBy: top.tagName.toLowerCase() };
  element.focus();
  const proto = tag === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value").set.call(element, value);
  element.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertFromPaste", data: value }));
  element.dispatchEvent(new Event("change", { bubbles: true }));
  const state = (window.__marley ??= { next: 1, byElement: new WeakMap(), byRef: new Map() });
  (state.pasted ??= new WeakSet()).add(element);
  return { chars: value.length };
}

/** A key the page shows must not be on a screenshot: every word that looks like one, and every field a key was pasted into, is blurred until unblurSecrets. */
export function blurSecrets() {
  const entropy = (word) => {
    const counts = new Map();
    for (const char of word) counts.set(char, (counts.get(char) ?? 0) + 1);
    let bits = 0;
    for (const count of counts.values()) bits -= (count / word.length) * Math.log2(count / word.length);
    return bits;
  };
  const looksSecret = (word) => word.length >= 20 && /[0-9]/.test(word) && /[A-Za-z]/.test(word) && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(word) && entropy(word) >= 3.8;
  const hasSecret = (text) => (String(text).match(/[A-Za-z0-9_-]{20,}/g) ?? []).some(looksSecret);
  const saved = (window.__marleyBlurred ??= []);
  const blur = (element) => {
    if (!element || saved.some((entry) => entry.element === element)) return;
    saved.push({ element, filter: element.style.filter });
    element.style.setProperty("filter", "blur(10px)", "important");
  };
  const walk = (root) => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) if (hasSecret(node.nodeValue)) blur(node.parentElement);
    for (const field of root.querySelectorAll("input, textarea")) {
      if (window.__marley?.pasted?.has(field) || hasSecret(field.value)) blur(field);
    }
    for (const element of root.querySelectorAll("*")) if (element.shadowRoot) walk(element.shadowRoot);
  };
  walk(document.body ?? document);
  return { blurred: saved.length };
}

export function unblurSecrets() {
  for (const { element, filter } of window.__marleyBlurred ?? []) {
    if (filter) element.style.filter = filter;
    else element.style.removeProperty("filter");
  }
  window.__marleyBlurred = [];
}

/** Read-only counterpart to blurSecrets: finds the viewport rects of elements carrying secret-shaped text or pasted keys without mutating the live DOM (no visible blur/unblur flicker). */
export function secretBoxes() {
  const entropy = (word) => {
    const counts = new Map();
    for (const char of word) counts.set(char, (counts.get(char) ?? 0) + 1);
    let bits = 0;
    for (const count of counts.values()) bits -= (count / word.length) * Math.log2(count / word.length);
    return bits;
  };
  const looksSecret = (word) => word.length >= 20 && /[0-9]/.test(word) && /[A-Za-z]/.test(word) && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(word) && entropy(word) >= 3.8;
  const hasSecret = (text) => (String(text).match(/[A-Za-z0-9_-]{20,}/g) ?? []).some(looksSecret);
  const seen = new Set();
  const boxes = [];
  const vw = Math.max(1, innerWidth);
  const vh = Math.max(1, innerHeight);
  const add = (element) => {
    if (!element || seen.has(element)) return;
    seen.add(element);
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const x = Math.max(0, rect.left);
    const y = Math.max(0, rect.top);
    const right = Math.min(vw, rect.right);
    const bottom = Math.min(vh, rect.bottom);
    if (right > x && bottom > y) boxes.push({ x, y, w: right - x, h: bottom - y });
  };
  const walk = (root) => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) if (hasSecret(node.nodeValue)) add(node.parentElement);
    for (const field of root.querySelectorAll("input, textarea")) {
      if (window.__marley?.pasted?.has(field) || hasSecret(field.value)) add(field);
    }
    for (const element of root.querySelectorAll("*")) if (element.shadowRoot) walk(element.shadowRoot);
  };
  walk(document.body ?? document);
  return { vw, vh, boxes };
}

/** Puts the held key on the system clipboard from the page it came from (so the owner can also paste it by hand). True when it worked. */
export async function writeClipboard(value) {
  try {
    await navigator.clipboard.writeText(value);
    return true;
  } catch {
    const field = document.createElement("textarea");
    field.value = value;
    field.style.cssText = "position:fixed;top:0;left:0;opacity:0";
    document.body.append(field);
    field.select();
    const ok = document.execCommand("copy");
    field.remove();
    return ok;
  }
}

/**
 * Marley Co-Pilot spotlight: a non-destructive overlay ring plus a one-line pill on the element a Brand Brain entity matched.
 * It never edits page data and never clicks. Serialized with toString() (executeScript or Runtime.evaluate), so it uses nothing outside itself.
 * spec: { selectorHint, textMatch, label, tone: "accent" | "warning" | "danger", message }. Returns { found, mode: "element" | "toast", matchedBy }.
 */
export function spotlightElement(spec) {
  const COLORS = { accent: "#e3ff45", warning: "#f2c94c", danger: "#ff7a45" };
  const ID = "__marley-spotlight";
  document.getElementById(ID)?.__marleyCleanup?.();
  const tone = COLORS[spec?.tone] ? spec.tone : "accent";
  const color = COLORS[tone];
  const selectorHint = typeof spec?.selectorHint === "string" ? spec.selectorHint.trim() : "";
  const needle = typeof spec?.textMatch === "string" ? spec.textMatch.trim().toLowerCase() : "";
  const message = String(spec?.message || spec?.label || "").slice(0, 140);

  const visible = (element) => {
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const style = getComputedStyle(element);
    return style.visibility !== "hidden" && style.display !== "none" && Number(style.opacity) !== 0;
  };
  const holdsNeedle = (element) => needle !== "" && String(element.innerText ?? element.textContent ?? "").toLowerCase().includes(needle);

  let target = null;
  let matchedBy = "none";
  if (selectorHint) {
    try {
      const candidates = [...document.querySelectorAll(selectorHint)].filter(visible);
      target = candidates.find(holdsNeedle) ?? candidates[0] ?? null;
      if (target) matchedBy = "selector";
    } catch {
      target = null;
    }
  }
  if (!target && needle) {
    const walker = document.createTreeWalker(document.body ?? document, NodeFilter.SHOW_TEXT);
    let first = null;
    let inView = null;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement;
      if (!parent || parent.closest("script,style,noscript,#" + ID)) continue;
      if (!String(node.nodeValue).toLowerCase().includes(needle) || !visible(parent)) continue;
      first ??= parent;
      const rect = parent.getBoundingClientRect();
      if (!inView && rect.bottom > 0 && rect.top < innerHeight) inView = parent;
      if (inView) break;
    }
    const hit = inView ?? first;
    if (hit) {
      const row = hit.closest("tr,[role=row],li,[role=listitem],article");
      target = row && visible(row) && row.getBoundingClientRect().height < innerHeight * 0.6 ? row : hit;
      matchedBy = "text";
    }
  }
  if (target) target.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });

  const host = document.createElement("div");
  host.id = ID;
  host.setAttribute("aria-hidden", "true");
  host.style.cssText = "position:fixed;inset:0;z-index:2147483647;pointer-events:none;margin:0;padding:0;border:0;";

  const ring = document.createElement("div");
  ring.style.cssText = "position:fixed;box-sizing:border-box;pointer-events:none;border-radius:8px;border:2px solid " + color + ";box-shadow:0 0 0 4px " + color + "40,0 0 24px " + color + "55;";

  const pill = document.createElement("div");
  pill.style.cssText = "position:fixed;box-sizing:border-box;pointer-events:none;display:flex;align-items:center;gap:8px;max-width:min(380px,calc(100vw - 24px));padding:6px 8px 6px 12px;border-radius:999px;background:#121212;color:#f2f2f2;border:1px solid " + color + ";font:600 12px/1.3 system-ui,-apple-system,sans-serif;box-shadow:0 6px 24px rgba(0,0,0,.35);";
  const dot = document.createElement("span");
  dot.style.cssText = "flex:none;width:8px;height:8px;border-radius:50%;background:" + color + ";";
  const text = document.createElement("span");
  text.textContent = message || "Marley";
  text.style.cssText = "min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;";
  const close = document.createElement("button");
  close.type = "button";
  close.textContent = "\u00d7";
  close.setAttribute("aria-label", "Dismiss Marley highlight");
  close.style.cssText = "pointer-events:auto;flex:none;width:20px;height:20px;border-radius:50%;border:0;padding:0;background:#2e2e2e;color:#f2f2f2;font:600 14px/20px system-ui,sans-serif;cursor:pointer;";
  pill.append(dot, text, close);
  host.append(ring, pill);
  (document.documentElement ?? document.body).append(host);

  let frame = 0;
  const place = () => {
    frame = 0;
    if (target?.isConnected) {
      const rect = target.getBoundingClientRect();
      ring.style.display = "block";
      ring.style.left = Math.max(rect.left - 4, 0) + "px";
      ring.style.top = Math.max(rect.top - 4, 0) + "px";
      ring.style.width = Math.max(rect.width + 8, 8) + "px";
      ring.style.height = Math.max(rect.height + 8, 8) + "px";
      const pillHeight = pill.offsetHeight || 30;
      const above = rect.top - pillHeight - 10;
      pill.style.top = (above >= 8 ? above : Math.min(rect.bottom + 10, innerHeight - pillHeight - 8)) + "px";
      pill.style.left = Math.min(Math.max(rect.left, 12), Math.max(innerWidth - pill.offsetWidth - 12, 12)) + "px";
      pill.style.right = "auto";
    } else {
      ring.style.display = "none";
      pill.style.top = "16px";
      pill.style.right = "16px";
      pill.style.left = "auto";
    }
  };
  const schedule = () => {
    if (!frame) frame = requestAnimationFrame(place);
  };
  const timer = setTimeout(() => host.__marleyCleanup?.(), 12000);
  host.__marleyCleanup = () => {
    clearTimeout(timer);
    if (frame) cancelAnimationFrame(frame);
    removeEventListener("scroll", schedule, true);
    removeEventListener("resize", schedule);
    host.remove();
  };
  close.addEventListener("click", () => host.__marleyCleanup());
  addEventListener("scroll", schedule, true);
  addEventListener("resize", schedule);
  place();
  if (target && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
    ring.animate([{ opacity: 0.35 }, { opacity: 1 }, { opacity: 0.35 }], { duration: 1600, iterations: 3 });
  }
  return { found: Boolean(target), mode: target ? "element" : "toast", matchedBy };
}

/** Removes the Marley spotlight overlay, if any. */
export function clearSpotlight() {
  const host = document.getElementById("__marley-spotlight");
  if (!host) return { cleared: false };
  host.__marleyCleanup?.();
  return { cleared: true };
}

/** Marks the element of `ref` so the spotlight can circle it. One element carries the mark at a time. */
export function markRef(ref) {
  const MARK = "data-marley-point";
  document.querySelectorAll("[" + MARK + "]").forEach((el) => el.removeAttribute(MARK));
  const element = window.__marley?.byRef.get(ref)?.deref();
  if (!element || !element.isConnected) throw new Error(`stale-ref: ${ref} is not on the page any more; take a new snapshot`);
  element.setAttribute(MARK, "1");
  return { marked: true };
}
