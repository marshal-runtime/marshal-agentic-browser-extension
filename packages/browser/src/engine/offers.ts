/**
 * The actions the step engine offers the decision model, built in code from the snapshot. The model's only answer is
 * one of these strings, so it can choose an operation and a target but never invent either. Shape follows
 * browser-do.ts (`click e12`, `type e3 email`, `submit e3`), plus `select`, `back`, `wait` and `need_value`.
 *
 * Mouse gestures (a backend with `gestures`, the managed Chrome) are offered per element only where the page gives a
 * typed reason: the element's `gestures` (what it listens for, page/snapshot-script.ts e) or its slider `range`.
 *   double_click eN  it listens for dblclick          right_click eN  it listens for contextmenu
 *   hover eN         it listens for mouseenter/over   drag eN         it listens for pointer/mouse down or dragstart
 *   set eN           a range input or role=slider     click_at eN     a canvas, picture or drawing that listens for clicks
 * Offering every gesture on every element would multiply the options the decision's confidence spreads over (30-40
 * offers already); this way a page with no such listener gets exactly the offers it got before. Where a drag goes and
 * where inside a drawing to click are not offers: they are found by looking once the gesture is chosen
 * (engine/point.ts), and a slider's value rides as a conditional question in the same request (engine/gestures.ts).
 */
import { isSecret } from './guards.js';
import type { Snapshot, SnapshotElement, TargetAction } from '../target.js';

export const MAX_OFFERS = 200;
const MAX_TYPE_OFFERS = 40;
const MAX_OPTIONS_PER_SELECT = 12;
/**
 * Offscreen elements offered at most: the page reader's own cap (60, snapshot-script.ts), so a row scrolled out of a
 * list (bench scroll-inner: "Nordic cabinet" was the 43rd offscreen row at 40) can still be clicked; the click scrolls
 * it into view.
 */
const MAX_OFFSCREEN = 60;

export type OfferKind =
  | 'click'
  | 'type'
  | 'select'
  | 'submit'
  | 'scroll_down'
  | 'scroll_up'
  | 'back'
  | 'wait'
  | 'done'
  | 'blocked'
  | 'ask_owner'
  | 'need_value'
  | 'pointer'
  | 'double_click'
  | 'right_click'
  | 'hover'
  | 'drag'
  | 'set'
  | 'click_at';

export interface Offer {
  readonly action: string;
  readonly kind: OfferKind;
  readonly description: string;
  readonly element?: SnapshotElement;
  /** For `type`: the caller's value name. The text itself is read from `values` only when acting. */
  readonly valueName?: string;
  /** For `select`: the option value. */
  readonly optionValue?: string;
  /** For `set`: the slider value, read from the decision's `value_<ref>` answer (engine/gestures.ts). */
  readonly value?: number;
}

export interface OfferContext {
  readonly values: Readonly<Record<string, string>>;
  readonly lastTyped: string | null;
  readonly canGoBack: boolean;
  /** The mouse model (src/hands) can act on this page: offer `pointer` for what no listed element covers. */
  readonly pointer?: boolean;
  /** The backend does mouse gestures by code (Target.gestures): offer them where the page gives a reason. */
  readonly gestures?: boolean;
}

/** Elements a click lands somewhere inside (a drawing, a picture): `click_at` finds the spot by looking. */
const SPOT_TAGS: ReadonlySet<string> = new Set(['canvas', 'img', 'svg', 'video']);
const SPOT_MIN_SIDE = 60;
const GESTURE_WORDS: Readonly<Record<string, string>> = {
  click: 'click',
  dblclick: 'double-click',
  contextmenu: 'right-click',
  hover: 'hover',
  drag: 'drag',
};

/** What the page listens for on the element, and a slider's numbers, in words ('' when nothing). */
export function listensFor(element: SnapshotElement): string {
  const words = (element.gestures ?? []).map((gesture) => GESTURE_WORDS[gesture] ?? gesture);
  const parts = words.length ? [`listens for ${words.join(', ')}`] : [];
  if (element.range)
    parts.push(
      `slider now ${String(element.range.now)}, from ${String(element.range.min)} to ${String(element.range.max)}`,
    );
  return parts.join('; ');
}

/** The gesture offers an element gets (see the header): none without a typed reason from the page. */
function gestureOffers(element: SnapshotElement, described: string): Offer[] {
  const gestures = new Set(element.gestures ?? []);
  const out: Offer[] = [];
  const offer = (kind: OfferKind, verb: string, description: string): void => {
    out.push({ action: `${verb} ${element.ref}`, kind, element, description });
  };
  if (gestures.has('dblclick')) offer('double_click', 'double_click', `double-click ${described}`);
  if (gestures.has('contextmenu'))
    offer('right_click', 'right_click', `right-click ${described} (opens its own menu)`);
  if (gestures.has('hover'))
    offer(
      'hover',
      'hover',
      `move the mouse over ${described} without clicking (shows what opens on hover)`,
    );
  if (gestures.has('drag'))
    offer(
      'drag',
      'drag',
      `drag ${described} with the mouse button held (to another place, or a knob along its track); where to drop it is chosen next by looking`,
    );
  if (element.range) offer('set', 'set', `set the slider ${described} to a value`);
  const box = element.box;
  if (
    gestures.has('click') &&
    SPOT_TAGS.has(element.tag) &&
    box &&
    box[2] >= SPOT_MIN_SIDE &&
    box[3] >= SPOT_MIN_SIDE
  )
    offer(
      'click_at',
      'click_at',
      `click one spot inside ${described} (a shape or place in it); the spot is found next by looking`,
    );
  return out;
}

/** Values shorter than this are not masked: a one- or two-letter value would turn every word of a page into a token. */
export const MIN_MASKED_VALUE = 3;

/**
 * Every place a caller value appears in text sent to the model becomes `⟨value <name>⟩`: the model never reads the
 * value, yet it can see where the page shows it (a "Results for ⟨value query⟩" heading), which is what lets it confirm a
 * goal that names a value (bench: httpbin-form and the shop fixtures failed for want of it). Case-sensitive, longest
 * value first. The screenshot still shows the page as it is.
 */
export function maskValues(text: string, values: Readonly<Record<string, string>>): string {
  let out = text;
  for (const [name, value] of maskable(values)) out = out.split(value).join(`⟨value ${name}⟩`);
  return out;
}

/**
 * The goal as the decision reads it: a value's text written into the goal (Live's do writes it there) reads as
 * `the value "<name>"`, the words a goal uses when it names the value, quotes around the text dropped. With the text
 * masked as ⟨value name⟩ instead, `done` came back less sure on the same page (form fixture, 4 runs each: done
 * 0.58-0.86 and one low_confidence, against 0.88-0.92 with the goal naming the value).
 */
export function maskGoal(goal: string, values: Readonly<Record<string, string>>): string {
  let out = goal;
  for (const [name, value] of maskable(values)) {
    const named = `the value "${name}"`;
    out = out.split(`"${value}"`).join(named).split(value).join(named);
  }
  return out;
}

/** Puts the values back into data the model extracted from masked text (strings at any depth). */
export function unmaskValues(data: unknown, values: Readonly<Record<string, string>>): unknown {
  if (typeof data === 'string') {
    let out = data;
    for (const [name, value] of maskable(values)) out = out.split(`⟨value ${name}⟩`).join(value);
    return out;
  }
  if (Array.isArray(data)) return data.map((item) => unmaskValues(item, values));
  if (data && typeof data === 'object')
    return Object.fromEntries(
      Object.entries(data).map(([key, item]) => [key, unmaskValues(item, values)]),
    );
  return data;
}

function maskable(values: Readonly<Record<string, string>>): [string, string][] {
  return Object.entries(values)
    .filter(([, value]) => value.length >= MIN_MASKED_VALUE)
    .sort((a, b) => b[1].length - a[1].length);
}

/**
 * A field that holds one of the caller's values is described by the value's NAME: the values are typed into the page
 * but never sent to the model (the capability promises names, not values), and a typed field echoes its text back.
 */
function fieldValue(element: SnapshotElement, values: Readonly<Record<string, string>>): string {
  if (!element.value) return 'empty';
  if (isSecret(element)) return 'value "(hidden)"';
  const held = Object.entries(values).find(
    ([, value]) => value !== '' && element.value?.includes(value),
  );
  return held ? `holds the value "${held[0]}"` : `value "${clip(element.value, 60)}"`;
}

export function describeElement(
  element: SnapshotElement,
  values: Readonly<Record<string, string>> = {},
): string {
  const role = element.role || element.tag || 'element';
  const bits = [`${role}${element.label ? ` "${clip(element.label, 80)}"` : ''}`];
  if (element.kind === 'fill') bits.push(fieldValue(element, values));
  if (element.kind === 'select' && element.value) bits.push(`now "${clip(element.value, 40)}"`);
  if (element.href) bits.push(`to ${shortUrl(element.href)}`);
  if (element.checked !== undefined)
    bits.push(element.checked === 'true' ? 'checked' : 'unchecked');
  const listens = listensFor(element);
  if (listens) bits.push(listens);
  if (element.near) bits.push(`near "${clip(element.near, 40)}"`);
  bits.push(element.offscreen ? 'offscreen' : (element.where ?? ''));
  // A label, link address or nearby text can echo a value too ("Results for shoes").
  return maskValues(bits.filter(Boolean).join(', '), values);
}

export function buildOffers(snapshot: Snapshot, context: OfferContext): Offer[] {
  const list: Offer[] = [];
  let typeOffers = 0;
  let offscreen = 0;
  const elements = [...snapshot.elements].sort(
    (a, b) => Number(a.offscreen ?? false) - Number(b.offscreen ?? false),
  );
  for (const element of elements) {
    if (list.length >= MAX_OFFERS - 8) break;
    // A secret field is offered for nothing at all, a click included.
    if (isSecret(element)) continue;
    if (element.offscreen) {
      if (offscreen >= MAX_OFFSCREEN) continue;
      offscreen += 1;
    }
    const described = describeElement(element, context.values);
    if (element.kind === 'fill') {
      for (const [name, value] of Object.entries(context.values)) {
        if (typeOffers >= MAX_TYPE_OFFERS || element.value === value) continue;
        typeOffers += 1;
        list.push({
          action: `type ${element.ref} ${name}`,
          kind: 'type',
          element,
          valueName: name,
          description: `type the value "${name}" into ${described}`,
        });
      }
      if (context.lastTyped === element.ref) {
        list.push({
          action: `submit ${element.ref}`,
          kind: 'submit',
          element,
          // A field in no form (the snapshot knows every form's fields) submits nothing on Enter by itself: said as a
          // typed fact, since a page script may still handle the key (warm form run: Enter there, then unsure).
          description:
            snapshot.formActionsKnown === true && !element.formAction
              ? `press Enter in ${described} (it is in no form: Enter does something only if the page's own script handles the key)`
              : `press Enter in ${described}`,
        });
      }
      continue;
    }
    if (element.kind === 'select') {
      (element.options ?? []).slice(0, MAX_OPTIONS_PER_SELECT).forEach((option, index) => {
        list.push({
          action: `select ${element.ref} o${String(index + 1)}`,
          kind: 'select',
          element,
          optionValue: option.value,
          description: maskValues(
            `set ${described} to "${clip(option.label, 60)}"`,
            context.values,
          ),
        });
      });
      continue;
    }
    list.push({
      action: `click ${element.ref}`,
      kind: 'click',
      element,
      description: `click ${described}`,
    });
    if (context.gestures) list.push(...gestureOffers(element, described));
  }
  if (snapshot.canScrollDown)
    list.push({
      action: 'scroll_down',
      kind: 'scroll_down',
      description: 'scroll down to see more of the page',
    });
  if (snapshot.canScrollUp)
    list.push({ action: 'scroll_up', kind: 'scroll_up', description: 'scroll back up' });
  if (context.canGoBack)
    list.push({ action: 'back', kind: 'back', description: 'go back to the previous page' });
  if (context.pointer)
    list.push({
      action: 'pointer',
      kind: 'pointer',
      description:
        'a slow vision mouse model (3-15 s), only for a mouse gesture no other offered action can do: a drag, hover, right-click or double-click on something that has no such offer, or a click on something with no element in the list and no click_at',
    });
  list.push(
    {
      action: 'wait',
      kind: 'wait',
      description: 'wait for the page to finish loading or updating',
    },
    {
      action: 'done',
      kind: 'done',
      description: 'the page visibly shows the whole goal is satisfied',
    },
    { action: 'blocked', kind: 'blocked', description: 'no offered action can make progress' },
    {
      action: 'ask_owner',
      kind: 'ask_owner',
      description:
        'the next step picks an account, grants or connects something, accepts terms, pays or sends, or needs a choice only the person can make',
    },
    {
      action: 'need_value',
      kind: 'need_value',
      description: 'a field must be filled with text that was not offered as a value',
    },
  );
  return list;
}

/** The action a chosen offer performs, reading typed text from `values` only. */
export function actionOf(
  offer: Offer,
  values: Readonly<Record<string, string>>,
): TargetAction | null {
  switch (offer.kind) {
    case 'click':
      return offer.element ? { kind: 'click', ref: offer.element.ref } : null;
    case 'type': {
      if (!offer.element || offer.valueName === undefined) return null;
      const text = values[offer.valueName];
      return text === undefined ? null : { kind: 'type', ref: offer.element.ref, text };
    }
    case 'select':
      return offer.element && offer.optionValue !== undefined
        ? { kind: 'select', ref: offer.element.ref, value: offer.optionValue }
        : null;
    case 'submit':
      return offer.element ? { kind: 'submit', ref: offer.element.ref } : null;
    case 'scroll_down':
      return { kind: 'scroll', direction: 'down' };
    case 'scroll_up':
      return { kind: 'scroll', direction: 'up' };
    case 'back':
      return { kind: 'back' };
    case 'wait':
      return { kind: 'wait', ms: 1000 };
    case 'double_click':
    case 'right_click':
    case 'hover':
      return offer.element ? { kind: offer.kind, ref: offer.element.ref } : null;
    case 'set':
      return offer.element && offer.value !== undefined && Number.isFinite(offer.value)
        ? { kind: 'set_value', ref: offer.element.ref, value: offer.value }
        : null;
    // drag and click_at need a point found by looking first (engine/point.ts): task.ts builds those actions.
    default:
      return null;
  }
}

export function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function shortUrl(href: string): string {
  try {
    const url = new URL(href);
    return clip(`${url.hostname}${url.pathname === '/' ? '' : url.pathname}`, 80);
  } catch {
    return clip(href, 80);
  }
}
