/** What the end check gets of the pages a drive was shown before the last one (src/engine/shown.ts). */
import { describe, expect, it } from 'vitest';
import { ShownPages } from '../src/engine/shown.js';

const at = (url: string): { url: string; title: string } => ({ url, title: 'T' });

describe('the pages shown before', () => {
  it('leave out the page as it is now, and keep one view of a page seen again', () => {
    const shown = new ShownPages();
    for (const [url, text] of [
      ['a', 'list'],
      ['b', 'price 5'],
      ['a', 'list'],
      ['c', 'last'],
    ] as const)
      shown.add(at(url), text);
    expect(shown.before('c', {}, true)).toEqual({
      text: '[a (T)]\nlist\n[b (T)]\nprice 5',
      dropped: '',
    });
  });

  it('keep the changed part of an earlier view whole, apart from the latest one', () => {
    const shown = new ShownPages();
    shown.add(at('a'), 'Shoes\nRed\nEmber\n$71\nin stock\nFooter');
    shown.add(at('a'), 'Shoes\nBlue\nCoast\n$59\nin stock\nFooter');
    expect(shown.changed('a')).toBe(true);
    expect(shown.before('a', {}, false).text).toBe('');
    expect(shown.before('a', {}, true).text).toBe(
      '[a (T), no longer shown there: this was replaced later]\nRed\nEmber\n$71',
    );
    shown.add(at('b'), 'other');
    expect(shown.before('b', {}, false).text).toContain('$59');
    expect(shown.before('b', {}, false).text).toContain('$71');
  });

  it('drop nothing but a view the next one only added to', () => {
    const shown = new ShownPages();
    shown.add(at('a'), 'one');
    shown.add(at('a'), 'one\ntwo');
    expect(shown.changed('a')).toBe(false);
  });

  it('are cut when they are too long, the long ones first, and say what is left out', () => {
    const shown = new ShownPages();
    shown.add(at('long'), 'x'.repeat(30_000));
    shown.add(at('short'), 'price 5');
    shown.add(at('now'), '');
    const { text, dropped } = shown.before('now', {}, false);
    expect(text).toContain('price 5');
    expect(text).toContain('(cut here)');
    expect(text.length).toBeLessThan(20_200);
    expect(dropped).toBe('10007 characters of long');
    for (let index = 0; index < 45; index += 1) shown.add(at(String(index)), 'y');
    expect(shown.before('now', {}, false).dropped).toContain('oldest views');
  });

  it('never show a supplied value', () => {
    const shown = new ShownPages();
    shown.add(at('a'), 'Hello Ann Lee');
    expect(shown.before('b', { name: 'Ann Lee' }, false).text).toContain('Hello ⟨value name⟩');
  });
});
