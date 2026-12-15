import { describe, expect, it } from 'vitest';
import { ManagedTab } from '../src/chrome/tab.js';
import { runTask } from '../src/engine/task.js';
import { el, FakeDecider, FakeTarget, page, saveShot } from './helpers.js';

const URL = 'https://shop.test/board';
const noSleep = (): Promise<void> => Promise.resolve();

/** A target that counts release() (a held drag let go) and when it came. */
class HoldingTarget extends FakeTarget {
  readonly releases: string[] = [];
  release(): Promise<void> {
    this.releases.push(this.actions.length === 0 ? 'before any action' : 'after actions');
    return Promise.resolve();
  }
}

const board = (): ReturnType<typeof page> =>
  page(URL, [el('e1', { label: 'Candle', gestures: ['drag'] })]);

describe('a held drag never outlives its task', () => {
  it('is let go when the task starts and when it ends', async () => {
    const target = new HoldingTarget([board()]);
    const result = await runTask(
      {
        target,
        decider: new FakeDecider([{ choice: 'click e1' }, { choice: 'done', goalMet: 0.95 }]),
        saveShot,
        sleep: noSleep,
      },
      { goal: 'open the candle' },
    );
    expect(result.status).toBe('done');
    expect(target.releases).toEqual(['before any action', 'after actions']);
  });

  it('is let go when the task is cancelled', async () => {
    const controller = new AbortController();
    const target = new HoldingTarget([board()]);
    const decider = new FakeDecider([{ choice: 'click e1' }]);
    const original = decider.judge.bind(decider);
    decider.judge = (input) => {
      controller.abort();
      return original(input);
    };
    const result = await runTask(
      { target, decider, saveShot, sleep: noSleep, signal: controller.signal },
      { goal: 'open the candle' },
    );
    expect(result.status).toBe('cancelled');
    expect(target.releases).toHaveLength(2);
  });

  it('is let go when the task throws', async () => {
    const target = new HoldingTarget([board()]);
    target.snapshot = () => Promise.reject(new Error('tab crashed'));
    await runTask(
      { target, decider: new FakeDecider([{ choice: 'done' }]), saveShot, sleep: noSleep },
      { goal: 'open the candle' },
    ).catch(() => undefined);
    expect(target.releases).toHaveLength(2);
  });

  it('is let go when the session closes (ManagedTab.close releases before it closes the tab)', async () => {
    const calls: string[] = [];
    const tab = {
      closed: false,
      release: () => {
        calls.push('release');
        return Promise.resolve();
      },
      offEvents: () => calls.push('offEvents'),
      dialogWaiters: new Map(),
      hub: undefined,
      cdp: { closed: true },
    };
    await (ManagedTab.prototype.close as (this: unknown) => Promise<void>).call(tab);
    expect(calls).toEqual(['release', 'offEvents']);
  });
});
