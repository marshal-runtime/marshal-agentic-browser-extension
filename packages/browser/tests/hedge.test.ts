import { describe, expect, it } from 'vitest';
import { createHostDecider, DecideError, hedged, hedgeDelay } from '../src/engine/decider.js';
import { pageChange, promptOf } from '../src/engine/task.js';
import type { RuntimeExecResponse, RuntimeExecuteFn } from '../src/contracts.js';
import { el, page } from './helpers.js';

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('hedged decisions: the delay', () => {
  it('is 2.5 s until five answers were timed', () => {
    expect(hedgeDelay([])).toBe(2500);
    expect(hedgeDelay([400, 500, 600, 700])).toBe(2500);
  });

  it('is Q3 + 1.5 x IQR of the ring, clamped to 0.7-6 s', () => {
    // Q1 500, Q3 700: 700 + 1.5 * 200 = 1000.
    expect(hedgeDelay([400, 500, 500, 600, 700, 700, 800])).toBe(1000);
    expect(hedgeDelay([100, 100, 100, 100, 100])).toBe(700);
    expect(hedgeDelay([1000, 3000, 5000, 7000, 9000])).toBe(6000);
  });
});

describe('hedged decisions: who answers', () => {
  it('a slow first request is asked again after the delay, and the first answer wins', async () => {
    const answers = ['slow', 'fast'];
    let calls = 0;
    const result = await hedged(async () => {
      const mine = answers[calls] as string;
      calls += 1;
      await wait(mine === 'slow' ? 200 : 10);
      return mine;
    }, 30);
    expect(result).toBe('fast');
    expect(calls).toBe(2);
  });

  it('an answer before the delay sends nothing more', async () => {
    let calls = 0;
    const result = await hedged(async () => {
      calls += 1;
      await wait(5);
      return 'ok';
    }, 100);
    await wait(150);
    expect(result).toBe('ok');
    expect(calls).toBe(1);
  });

  it('an error before the hedge fires is the answer: no second request', async () => {
    let calls = 0;
    await expect(
      hedged(async () => {
        calls += 1;
        await wait(5);
        throw new Error('refused');
      }, 50),
    ).rejects.toThrow('refused');
    await wait(80);
    expect(calls).toBe(1);
  });

  it('a refusal from the host is never sent again', async () => {
    let calls = 0;
    const execute: RuntimeExecuteFn = () => {
      calls += 1;
      return Promise.resolve({
        status: 'denied',
        error: { code: 'DENIED', message: 'not allowed' },
      } as unknown as RuntimeExecResponse);
    };
    const decider = createHostDecider(execute);
    await expect(
      decider.judge({ state: 's', questions: { q: { type: 'predicate', instructions: 'i' } } }),
    ).rejects.toBeInstanceOf(DecideError);
    await wait(50);
    expect(calls).toBe(1);
  });
});

describe('page diff in the decision prompt', () => {
  const URL = 'https://shop.test/list';
  const long = Array.from({ length: 60 }, (_, i) => `Item number ${String(i)} in the list`).join(
    '\n',
  );
  const elements = Array.from({ length: 30 }, (_, i) =>
    el(`e${String(i + 1)}`, { label: `Button ${String(i)}` }),
  );

  it('is used on the same page when the page is long and the change is small', () => {
    const before = page(URL, elements, long);
    const after = page(URL, elements, `${long}\nAdded to cart`);
    expect(pageChange({ url: URL, text: before.text }, after)).toBe('+ Added to cart');
  });

  it('is not used on another page, on a short page, or for a large change', () => {
    const before = page(URL, elements, long);
    expect(
      pageChange({ url: URL, text: long }, page(`${URL}?p=2`, elements, `${long}\nx`)),
    ).toBeNull();
    expect(pageChange({ url: URL, text: 'short' }, page(URL, elements, 'short\nx'))).toBeNull();
    const rewritten = long
      .split('\n')
      .map((line) => `${line} (sold out)`)
      .join('\n');
    expect(pageChange({ url: URL, text: before.text }, page(URL, elements, rewritten))).toBeNull();
  });

  it('keeps the element list whole when the text is sent as a diff', () => {
    const after = page(URL, elements, `${long}\nAdded to cart`);
    const prompt = promptOf('add to cart', after, {}, [], { url: URL, text: long });
    expect(prompt).toContain('What changed since the last decision');
    expect(prompt).toContain('+ Added to cart');
    expect(prompt).not.toContain('Item number 40');
    for (const element of elements) expect(prompt).toContain(`[${element.ref}]`);
  });
});
