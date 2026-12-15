import { describe, expect, it } from 'vitest';
import { parseAction } from '../src/capabilities.js';
import { sliderValues, valueQuestionsFor, withValue } from '../src/engine/gestures.js';
import { buildOffers } from '../src/engine/offers.js';
import { readoutOf } from '../src/engine/point.js';
import { el, page } from './helpers.js';

const URL = 'https://shop.test/';
const base = { values: {}, lastTyped: null, canGoBack: false };

describe('gesture offers', () => {
  it('offers a gesture only where the page listens for it, and only on a backend that does gestures', () => {
    const invoice = el('e1', {
      role: 'generic',
      tag: 'div',
      label: 'Invoice 42',
      gestures: ['dblclick'],
    });
    const file = el('e2', {
      role: 'generic',
      tag: 'div',
      label: 'report.pdf',
      gestures: ['contextmenu'],
    });
    const card = el('e3', { role: 'generic', tag: 'div', label: 'Candle', gestures: ['drag'] });
    const plain = el('e4');
    const snapshot = page(URL, [invoice, file, card, plain]);
    const actions = buildOffers(snapshot, { ...base, gestures: true }).map((offer) => offer.action);
    expect(actions).toEqual(
      expect.arrayContaining(['double_click e1', 'right_click e2', 'drag e3']),
    );
    expect(actions.filter((action) => action.endsWith(' e4'))).toEqual(['click e4']);
    const without = buildOffers(snapshot, base).map((offer) => offer.action);
    expect(without.some((action) => /^(double_click|right_click|drag) /.test(action))).toBe(false);
  });

  it('offers click_at only on a large clickable picture, and set on a slider', () => {
    const canvas = el('e1', {
      role: 'canvas',
      tag: 'canvas',
      label: '',
      gestures: ['click'],
      box: [0, 0, 400, 300],
    });
    const icon = el('e2', {
      role: 'img',
      tag: 'img',
      label: 'x',
      gestures: ['click'],
      box: [0, 0, 16, 16],
    });
    const volume = el('e3', {
      role: 'slider',
      tag: 'input',
      type: 'range',
      label: 'Volume',
      range: { min: 0, max: 100, step: 1, now: 50 },
    });
    const actions = buildOffers(page(URL, [canvas, icon, volume]), { ...base, gestures: true }).map(
      (offer) => offer.action,
    );
    expect(actions).toContain('click_at e1');
    expect(actions).not.toContain('click_at e2');
    expect(actions).toContain('set e3');
  });
});

describe('slider values', () => {
  it('lists the steps with the max and the value now, thinned past the cap', () => {
    expect(sliderValues({ min: 0, max: 10, step: 5, now: 7 })).toEqual(['0', '5', '7', '10']);
    const many = sliderValues({ min: 0, max: 10000, step: 1, now: 3 });
    expect(many.length).toBeLessThanOrEqual(204);
    expect(many).toContain('10000');
    expect(many).toContain('3');
  });

  it('asks one value question per set offer and reads its answer', () => {
    const volume = el('e3', {
      role: 'slider',
      tag: 'input',
      label: 'Volume',
      range: { min: 0, max: 100, step: 10, now: 50 },
    });
    const offers = buildOffers(page(URL, [volume]), { ...base, gestures: true });
    const set = offers.find((offer) => offer.kind === 'set');
    if (!set) throw new Error('no set offer');
    expect(Object.keys(valueQuestionsFor(offers))).toEqual(['value_e3']);
    const chosen = withValue(set, {
      value_e3: { type: 'choice', choice: '30', confidence: 0.9 },
    } as never);
    expect('offer' in chosen && chosen.offer.value).toBe(30);
    expect('why' in withValue(set, {})).toBe(true);
  });
});

describe('readoutOf', () => {
  it('finds the one line whose number followed the knob', () => {
    const before = 'Filters\nPrice: max $450\n$0\n$500\n3 results';
    const after = 'Filters\nPrice: max $239\n$0\n$500\n3 results';
    expect(readoutOf(before, after)).toMatchObject({ shape: 'Price: max $#', old: 450, now: 239 });
  });

  it('gives nothing when no number or more than one kind of line moved', () => {
    expect(readoutOf('Todo\nCandle', 'Done\nCandle')).toBeNull();
    expect(readoutOf('A 1\nB 2', 'A 3\nB 4')).toBeNull();
  });
});

describe('parseAction gestures', () => {
  it('parses drags to a ref or a point, and a slider value given as text', () => {
    expect(parseAction({ kind: 'drag', ref: 'e1', to: { ref: 'e2' } })).toMatchObject({
      kind: 'drag',
      ref: 'e1',
      to: { ref: 'e2' },
    });
    expect(
      parseAction({ kind: 'drag', ref: 'e1', to: { x: 10, y: 20 }, hold: true }),
    ).toMatchObject({ to: { x: 10, y: 20 }, hold: true });
    expect(parseAction({ kind: 'set_value', ref: 'e3', value: '30' })).toMatchObject({
      kind: 'set_value',
      value: 30,
    });
    expect(parseAction({ kind: 'double_click', ref: 'e1' })).toMatchObject({
      kind: 'double_click',
    });
  });
});
