import { describe, expect, it } from 'vitest';
import { runTask, type PointerEnd } from '../src/engine/task.js';
import type { DecideSchemaInput } from '../src/contracts.js';
import type { Decider } from '../src/engine/decider.js';
import type { ActOutcome } from '../src/target.js';
import { el, FakeDecider, FakeTarget, page, saveShot } from './helpers.js';

const URL = 'https://files.example.com/';
const noSleep = (): Promise<void> => Promise.resolve();

function criteriaOf(decider: FakeDecider): Record<string, string> {
  return (decider.judged[0]?.questions['next_action'] as { criteria: Record<string, string> })
    .criteria;
}

class Hands {
  readonly calls: { instruction: string; end?: PointerEnd }[] = [];
  readonly run = (instruction: string, end?: PointerEnd): Promise<ActOutcome> => {
    this.calls.push({ instruction, ...(end ? { end } : {}) });
    return Promise.resolve({ ok: true });
  };
}

/** The host's default schema model refuses (a retired model); a call naming a model answers. */
class RefusingDefault extends FakeDecider {
  override extract(input: DecideSchemaInput): ReturnType<Decider['extract']> {
    if (!input.model) {
      this.extracted.push(input);
      return Promise.reject(new Error('JEV_BAD_REQUEST: model retired'));
    }
    return super.extract(input);
  }
}

describe('pointer: the mouse model as the fallback hands', () => {
  const files = (): FakeTarget =>
    new FakeTarget([page(URL, [el('e1', { label: 'Open' })], 'My files')]);

  it('is not offered without hands', async () => {
    const decider = new FakeDecider([{ choice: 'done', goalMet: 0.95 }]);
    await runTask(
      { target: files(), decider, saveShot, sleep: noSleep },
      { goal: 'open Invoice 42' },
    );
    expect(Object.keys(criteriaOf(decider))).not.toContain('pointer');
  });

  it('runs the hands with the written instruction and end, once, and names it in the trace', async () => {
    const hands = new Hands();
    const decider = new FakeDecider(
      [{ choice: 'pointer' }, { choice: 'done', goalMet: 0.95 }],
      undefined,
      { instruction: 'Double-click the "Invoice 42" row', end: 'status' },
    );
    const target = files();
    const result = await runTask(
      { target, decider, saveShot, sleep: noSleep, hands: hands.run },
      { goal: 'open Invoice 42' },
    );
    expect(Object.keys(criteriaOf(decider))).toContain('pointer');
    expect(hands.calls).toEqual([
      { instruction: 'Double-click the "Invoice 42" row', end: 'status' },
    ]);
    expect(target.actions.filter((action) => action.kind !== 'navigate')).toEqual([]);
    expect(decider.extracted).toHaveLength(1);
    expect(result.trace.find((step) => step.action === 'pointer')?.note).toContain(
      'mouse: Double-click the "Invoice 42" row',
    );
  });

  it('asks pointerModel once when the default schema model refuses', async () => {
    const hands = new Hands();
    const decider = new RefusingDefault(
      [{ choice: 'pointer' }, { choice: 'done', goalMet: 0.95 }],
      undefined,
      { instruction: 'Right-click the "report.pdf" row', end: 'release' },
    );
    await runTask(
      {
        target: files(),
        decider,
        saveShot,
        sleep: noSleep,
        hands: hands.run,
        pointerModel: 'm-test',
      },
      { goal: 'rename report.pdf' },
    );
    expect(decider.extracted.map((input) => input.model)).toEqual([undefined, 'm-test']);
    expect(hands.calls).toEqual([
      { instruction: 'Right-click the "report.pdf" row', end: 'release' },
    ]);
  });
});
