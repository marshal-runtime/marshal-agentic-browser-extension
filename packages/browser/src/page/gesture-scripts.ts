/**
 * In-page scripts for the mouse gestures (chrome/tab.ts) and the pointing grid (engine/point.ts). Function BODIES, like
 * page/scripts.ts, resolving elements by the snapshot's paths.
 */
import { RESOLVE_PATH_SCRIPT } from './snapshot-walk.js';
import { MARKS_ID, RECT_SCRIPT } from './scripts.js';

/** The element's centre and box in viewport coordinates, without scrolling (a drag's drop target). */
export function rectScript(path: string): string {
  return `${RESOLVE_PATH_SCRIPT}${RECT_SCRIPT}
const el = __mjevResolve(${JSON.stringify(path)});
if (!el) return { ok: false, error: 'element-gone' };
const r = __mbRect(${JSON.stringify(path)}, el);
if (r.w <= 0 || r.h <= 0) return { ok: false, error: 'element-not-visible' };
return { ok: true, x: r.x + r.w / 2, y: r.y + r.h / 2, box: [r.x, r.y, r.w, r.h] };`;
}

/** A slider's numbers and geometry: a range input (min, max, step, value) or a role=slider (aria-value*). */
export function sliderScript(path: string): string {
  return `${RESOLVE_PATH_SCRIPT}${RECT_SCRIPT}
const el = __mjevResolve(${JSON.stringify(path)});
if (!el) return { ok: false, error: 'element-gone' };
const num = (v, d) => { const n = parseFloat(v); return Number.isFinite(n) ? n : d; };
const native = el.tagName === 'INPUT' && el.type === 'range';
if (!native && el.getAttribute('role') !== 'slider') return { ok: false, error: 'not-a-slider: the element is not a range input or role=slider' };
const r = __mbRect(${JSON.stringify(path)}, el);
return native
  ? { ok: true, native, min: num(el.min, 0), max: num(el.max, 100), step: el.step === 'any' ? 0 : num(el.step, 1), now: num(el.value, 0), box: [r.x, r.y, r.w, r.h] }
  : { ok: true, native, min: num(el.getAttribute('aria-valuemin'), 0), max: num(el.getAttribute('aria-valuemax'), 100), step: 0, now: num(el.getAttribute('aria-valuenow'), NaN), box: [r.x, r.y, r.w, r.h] };`;
}

/** The slider's value now (NaN when it has none). */
export function sliderValueScript(path: string): string {
  return `${RESOLVE_PATH_SCRIPT}
const el = __mjevResolve(${JSON.stringify(path)});
if (!el) return NaN;
const n = parseFloat(el.tagName === 'INPUT' ? el.value : el.getAttribute('aria-valuenow'));
return Number.isFinite(n) ? n : null;`;
}

/**
 * A grid over a viewport region: thin lines and a label in each cell's top-left corner (rows A, B, ..., columns 1, 2,
 * ...). The same fixed, pointer-transparent layer the decision marks use, so the live view holds its frames back.
 */
/** A ring with a "held here" tag at a viewport point, in the marks layer (removed with the marks). */
export function drawPointerScript(point: { readonly x: number; readonly y: number }): string {
  return `const old = document.getElementById(${JSON.stringify(MARKS_ID)});
if (old) old.remove();
const p = ${JSON.stringify({ x: point.x, y: point.y })};
const layer = document.createElement('div');
layer.id = ${JSON.stringify(MARKS_ID)};
layer.setAttribute('aria-hidden', 'true');
layer.style.cssText = 'position:fixed;inset:0;z-index:2147483647;pointer-events:none;';
const ring = document.createElement('div');
ring.style.cssText = 'position:fixed;box-sizing:border-box;width:28px;height:28px;border-radius:50%;border:3px solid #e00;box-shadow:0 0 0 2px #fff;left:' + (p.x - 14) + 'px;top:' + (p.y - 14) + 'px;';
const tag = document.createElement('div');
tag.textContent = 'held item here';
tag.style.cssText = 'position:fixed;background:#e00;color:#fff;font:bold 12px/1.2 sans-serif;padding:1px 4px;left:' + (p.x + 16) + 'px;top:' + (p.y - 8) + 'px;';
layer.appendChild(ring);
layer.appendChild(tag);
document.documentElement.appendChild(layer);
await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
return { ok: true };`;
}

export function drawGridScript(grid: {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly cols: number;
  readonly rows: number;
}): string {
  return `const old = document.getElementById(${JSON.stringify(MARKS_ID)});
if (old) old.remove();
const g = ${JSON.stringify(grid)};
const layer = document.createElement('div');
layer.id = ${JSON.stringify(MARKS_ID)};
layer.setAttribute('aria-hidden', 'true');
layer.style.cssText = 'position:fixed;inset:0;z-index:2147483647;pointer-events:none;';
const cw = g.w / g.cols, ch = g.h / g.rows;
const size = Math.max(9, Math.min(13, Math.floor(Math.min(cw, ch) / 3)));
for (let row = 0; row < g.rows; row++) for (let col = 0; col < g.cols; col++) {
  const cell = document.createElement('div');
  cell.style.cssText = 'position:fixed;box-sizing:border-box;border:1px solid rgba(0,0,0,.55);outline:1px solid rgba(255,255,255,.45);outline-offset:-2px;left:' + (g.x + col * cw) + 'px;top:' + (g.y + row * ch) + 'px;width:' + cw + 'px;height:' + ch + 'px;';
  const tag = document.createElement('div');
  tag.textContent = String.fromCharCode(65 + row) + (col + 1);
  tag.style.cssText = 'position:absolute;left:1px;top:1px;background:rgba(255,255,255,.85);color:#000;font:bold ' + size + 'px/1.1 monospace;padding:0 2px;';
  cell.appendChild(tag);
  layer.appendChild(cell);
}
document.documentElement.appendChild(layer);
await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
return { ok: true };`;
}
