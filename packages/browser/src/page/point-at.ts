/**
 * browser.live's point_at: a box with an arrow and a few words over the page, to show the person where something is.
 * Like mark-text.ts, the script is fixed here and the caller's words go in as JSON data, so no caller (and no model) ever
 * supplies code to the person's Chrome.
 *
 * What to point at is given by the exact words the page shows, or the name a control carries (aria-label, placeholder,
 * title, alt): finding them is a lookup, not a judgement. Words that are not there come back as missing with the names
 * that are, and the caller asks again. The drawing sits in a closed shadow root that takes no pointer events, so
 * snapshots do not read it and clicks go through it. It follows its targets while the page scrolls or moves.
 */
export interface PointAtMark {
  readonly text: string;
  readonly label?: string;
}

export interface PointAtResult {
  readonly shown: readonly string[];
  readonly missing: readonly string[];
  /** Names of controls in view, only when something was missing. */
  readonly names?: readonly string[];
}

/** An empty list clears what is drawn. */
export function pointAtScript(marks: readonly PointAtMark[]): string {
  return `(() => {
  const marks = ${JSON.stringify(marks)};
  const KEY = '__marshalPointAt';
  if (window[KEY]) window[KEY]();
  if (!marks.length || !document.body) return { shown: [], missing: [] };
  const squash = (text) => String(text || '').replace(/\\s+/g, '').toLowerCase();
  const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD']);
  const PRESS = 'button,a,[role="button"],[role="tab"],[role="menuitem"],[role="link"],summary';
  const NAMED = '[aria-label],[placeholder],[title],[alt],input[type="submit"],input[type="button"]';
  const seen = (el) => {
    const box = el.getBoundingClientRect();
    return box.width > 0 && box.height > 0 && (!el.checkVisibility || el.checkVisibility({ opacityProperty: true, visibilityProperty: true }));
  };
  const inView = (box) => box.bottom > 0 && box.right > 0 && box.top < innerHeight && box.left < innerWidth;
  const roots = [document.body];
  for (let i = 0; i < roots.length; i += 1)
    for (const el of roots[i].querySelectorAll('*')) if (el.shadowRoot) roots.push(el.shadowRoot);
  const holding = (el, wanted) => {
    if (SKIP.has(el.tagName) || !squash(el.textContent).includes(wanted)) return [];
    const inner = [...el.children].flatMap((child) => holding(child, wanted));
    return inner.length ? inner : seen(el) ? [el] : [];
  };
  const namesOf = (el) => [el.getAttribute('aria-label'), el.getAttribute('placeholder'), el.getAttribute('title'), el.getAttribute('alt'), el.tagName === 'INPUT' && (el.type === 'submit' || el.type === 'button') ? el.value : ''].filter(Boolean);
  const wordsIn = (el, text) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const at = node.data.toLowerCase().indexOf(text.toLowerCase());
      if (at < 0) continue;
      const range = document.createRange();
      range.setStart(node, at);
      range.setEnd(node, Math.min(node.length, at + text.length));
      return range;
    }
    return null;
  };
  const targetOf = (text) => {
    const wanted = squash(text);
    if (!wanted) return null;
    const found = [];
    for (const root of roots) {
      for (const child of root === document.body ? [root] : root.children)
        for (const el of holding(child, wanted)) if (el !== document.body) found.push({ el, size: squash(el.textContent).length, byText: true });
      for (const el of root.querySelectorAll(NAMED)) {
        const name = namesOf(el).map(squash).find((entry) => entry.includes(wanted));
        if (name && seen(el)) found.push({ el, size: name.length, byText: false });
      }
    }
    const rank = ({ el, size }) => (size === wanted.length ? 0 : 1e7) + (inView(el.getBoundingClientRect()) ? 0 : 1e6) + size;
    found.sort((a, b) => rank(a) - rank(b));
    const best = found[0];
    if (!best) return null;
    let el = best.el;
    if (best.byText) {
      const press = el.closest(PRESS);
      if (press && squash(press.textContent) === squash(el.textContent)) el = press;
      else if (best.size > wanted.length * 1.5) {
        const range = wordsIn(el, text.trim());
        if (range) return { el, box: () => range.getBoundingClientRect() };
      }
    }
    const control = el.closest('label') && el.closest('label').control;
    if (control && control !== el && seen(control))
      return {
        el,
        box: () => {
          const [a, b] = [el.getBoundingClientRect(), control.getBoundingClientRect()];
          const [left, top] = [Math.min(a.left, b.left), Math.min(a.top, b.top)];
          return new DOMRect(left, top, Math.max(a.right, b.right) - left, Math.max(a.bottom, b.bottom) - top);
        },
      };
    return { el, box: () => el.getBoundingClientRect() };
  };
  const targets = marks.map((mark) => ({ mark, target: targetOf(mark.text) }));
  const missing = targets.filter(({ target }) => !target).map(({ mark }) => mark.text);
  const drawn = targets.filter(({ target }) => target);
  const names = missing.length
    ? [...new Set(roots.flatMap((root) => [...root.querySelectorAll('a,button,input,select,textarea,[role]')]).filter((el) => seen(el) && inView(el.getBoundingClientRect())).map((el) => (namesOf(el)[0] || el.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 60)).filter(Boolean))].slice(0, 60)
    : undefined;
  if (!drawn.length) return { shown: [], missing, names };
  const first = drawn[0].target;
  const at = first.box();
  if (at.top < 0 || at.bottom > innerHeight || at.left < 0 || at.right > innerWidth) first.el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });

  const host = document.createElement('div');
  host.setAttribute('aria-hidden', 'true');
  host.style.cssText = 'all:initial;position:fixed;inset:0;width:100%;height:100%;margin:0;padding:0;border:0;background:transparent;overflow:visible;pointer-events:none;z-index:2147483647';
  const layer = host.attachShadow({ mode: 'closed' });
  document.documentElement.append(host);
  try { host.popover = 'manual'; host.showPopover(); } catch (e) { host.removeAttribute('popover'); }
  const COLOR = '#635bff';
  const GAP = 6;
  const ARROW = 26;
  const add = (css) => {
    const node = document.createElement('div');
    node.style.cssText = 'position:absolute;pointer-events:none;box-sizing:border-box;' + css;
    layer.append(node);
    return node;
  };
  const SVG = 'http://www.w3.org/2000/svg';
  const pieces = drawn.map(({ mark, target }) => {
    const box = add('border:3px solid ' + COLOR + ';border-radius:10px;box-shadow:0 0 0 4px rgba(99,91,255,.22)');
    if (!mark.label) return { target, box };
    const arrow = add('width:16px;height:' + ARROW + 'px;filter:drop-shadow(0 0 1.5px #fff) drop-shadow(0 0 1.5px #fff)');
    const svg = document.createElementNS(SVG, 'svg');
    svg.setAttribute('viewBox', '0 0 16 26');
    svg.setAttribute('width', '16');
    svg.setAttribute('height', String(ARROW));
    const path = document.createElementNS(SVG, 'path');
    path.setAttribute('d', 'M8 26V3M2 9l6-7 6 7');
    path.setAttribute('fill', 'none');
    path.setAttribute('stroke', COLOR);
    path.setAttribute('stroke-width', '3');
    path.setAttribute('stroke-linecap', 'round');
    path.setAttribute('stroke-linejoin', 'round');
    svg.append(path);
    arrow.append(svg);
    const tag = add('max-width:280px;width:max-content;padding:7px 12px;border-radius:9px;background:' + COLOR + ';color:#fff;font:600 15px/1.35 system-ui,sans-serif;box-shadow:0 4px 16px rgba(0,0,0,.28)');
    tag.dir = 'auto';
    tag.textContent = mark.label;
    return { target, box, arrow, tag };
  });
  const place = () => {
    const taken = [];
    let left = 0;
    for (const { target, box, arrow, tag } of pieces) {
      const r = target.el.isConnected ? target.box() : null;
      const shows = Boolean(r && r.width && r.height && inView(r));
      if (r && r.width) left += 1;
      for (const node of [box, arrow, tag]) if (node) node.style.visibility = shows ? 'visible' : 'hidden';
      if (!shows) continue;
      Object.assign(box.style, { left: r.left - GAP + 'px', top: r.top - GAP + 'px', width: r.width + GAP * 2 + 'px', height: r.height + GAP * 2 + 'px' });
      if (!tag) continue;
      const [w, h] = [tag.offsetWidth, tag.offsetHeight];
      const x = Math.min(Math.max(8, r.left + r.width / 2 - w / 2), Math.max(8, innerWidth - w - 8));
      const hits = (y) => taken.some((t) => x < t.x + t.w && t.x < x + w && y < t.y + t.h && t.y < y + h);
      const under = r.bottom + GAP + ARROW + 2;
      const over = r.top - GAP - ARROW - h - 2;
      const below = under + h <= innerHeight && !hits(under) ? true : over < 0 || hits(over);
      const y = Math.min(Math.max(4, below ? under : over), Math.max(4, innerHeight - h - 4));
      taken.push({ x, y, w, h });
      Object.assign(tag.style, { left: x + 'px', top: y + 'px' });
      const tip = Math.min(Math.max(x + 14, r.left + r.width / 2), x + w - 14) - 8;
      Object.assign(arrow.style, { left: tip + 'px', top: (below ? r.bottom + GAP + 1 : r.top - GAP - ARROW - 1) + 'px', transform: below ? 'none' : 'scaleY(-1)' });
    }
    return left;
  };
  let frame = 0;
  const clear = () => {
    cancelAnimationFrame(frame);
    host.remove();
    if (window[KEY] === clear) delete window[KEY];
  };
  const follow = () => {
    if (!place()) return clear();
    frame = requestAnimationFrame(follow);
  };
  Object.defineProperty(window, KEY, { value: clear, configurable: true, enumerable: false });
  place();
  frame = requestAnimationFrame(follow);
  for (const { box, arrow, tag } of pieces) for (const node of [box, arrow, tag]) if (node) node.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 160, easing: 'ease-out' });
  return { shown: drawn.map(({ mark }) => mark.text), missing, names };
})()`;
}
