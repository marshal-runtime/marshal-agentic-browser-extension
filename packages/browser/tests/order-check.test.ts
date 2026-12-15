import { describe, expect, it } from 'vitest';
import type { DecideSchemaInput } from '../src/contracts.js';
import type { Decider } from '../src/engine/decider.js';
import { runTask, type EngineSettings } from '../src/engine/task.js';
import { el, FakeDecider, FakeTarget, page, saveShot, type Turn } from './helpers.js';

const URL = 'app://com.apple.calculator/Calculator';
const KEYPAD = ['7', '8', '9', '1', '2', 'Multiply', 'Equals'].map((label, index) =>
  el(`e${String(index + 1)}`, { label, tag: 'AXButton', type: '' }),
);

function run(
  decider: Decider,
  target = new FakeTarget([page(URL, KEYPAD, '0')]),
  settings: Partial<EngineSettings> = {},
): ReturnType<typeof runTask> {
  return runTask(
    // Both are off by default: these tests turn them on.
    {
      target,
      decider,
      saveShot,
      sleep: () => Promise.resolve(),
      settings: { orderCheck: true, orderedRun: true, ...settings },
    },
    { goal: 'Calculate 12 times 7.', vision: false },
  );
}

class FailingExtract extends FakeDecider {
  override extract(input: DecideSchemaInput): ReturnType<Decider['extract']> {
    this.extracted.push(input);
    return Promise.reject(new Error('JEV_BAD_REQUEST: The model gpt-5-mini has been deprecated'));
  }
}

describe('order check: a near-tie is not pressed as if it were sure', () => {
  it('asks next_action again with the page actions and element lines reversed, and presses a pick both orders agree on', async () => {
    const target = new FakeTarget([page(URL, KEYPAD, '0')]);
    const decider = new FakeDecider([
      { choice: 'click e4', confidence: 0.4 },
      { choice: 'done', goalMet: 0.95 },
    ]);
    const result = await run(decider, target);
    expect(result.status).toBe('done');
    expect(target.actions).toEqual([{ kind: 'click', ref: 'e4' }]);
    const reversed = decider.checked[0];
    const asked = reversed?.questions['next_action_reversed'];
    expect(asked?.type).toBe('choice');
    const order = Object.keys(asked?.type === 'choice' ? asked.criteria : {});
    // Page actions last-first, the model's own choices after them as in the first question.
    expect(order.slice(0, 7)).toEqual([
      'click e7',
      'click e6',
      'click e5',
      'click e4',
      'click e3',
      'click e2',
      'click e1',
    ]);
    expect(order.at(-1)).toBe(
      Object.keys(
        decider.judged[0]?.questions['next_action']?.type === 'choice'
          ? decider.judged[0].questions['next_action'].criteria
          : {},
      ).at(-1),
    );
    const state = reversed?.state ?? '';
    expect(state.indexOf('[e7]')).toBeLessThan(state.indexOf('[e1]'));
    expect(decider.judged[0]?.state.indexOf('[e1]')).toBeLessThan(
      decider.judged[0]?.state.indexOf('[e7]') ?? 0,
    );
    expect(result.stats.modelCalls).toBe(4);
  });

  it('re-decides a pick the reversed list does not share, and stops before pressing when it happens twice', async () => {
    const target = new FakeTarget([page(URL, KEYPAD, '0')]);
    // Calculator, live.30: `7` at 0.51 in keypad order, `1` with the list reversed.
    const decider = new FakeDecider([
      { choice: 'click e1', confidence: 0.51, reversed: 'click e4', sameEffect: 0.05 },
    ]);
    const result = await run(decider, target);
    expect(target.actions).toEqual([]);
    expect(result.status).toBe('low_confidence');
    expect(result.reason).toBe('order_dependent');
    expect(result.candidates?.map((candidate) => candidate.action)).toEqual(
      expect.arrayContaining(['click e1', 'click e4']),
    );
    expect(decider.judged).toHaveLength(2);
    expect(decider.checked.filter((input) => 'same_effect' in input.questions)).toHaveLength(2);
    expect(result.trace.map((step) => step.note ?? '').join('\n')).toContain(
      'near-tie: click e1 0.51',
    );
  });

  it('presses one of two order-dependent picks when they do the same thing', async () => {
    const target = new FakeTarget([page(URL, KEYPAD, '0')]);
    const decider = new FakeDecider([
      { choice: 'click e5', confidence: 0.21, reversed: 'click e6', sameEffect: 0.9 },
      { choice: 'done', goalMet: 0.95 },
    ]);
    const result = await run(decider, target);
    expect(target.actions).toEqual([{ kind: 'click', ref: 'e5' }]);
    expect(result.trace.find((step) => step.action === 'click e5')?.note).toContain(
      'order check: click e6 with the list reversed, the same effect (0.90)',
    );
  });

  it('presses the retry when its two orders agree', async () => {
    const target = new FakeTarget([page(URL, KEYPAD, '0')]);
    const decider = new FakeDecider([
      { choice: 'click e1', confidence: 0.51, reversed: 'click e4' },
      { choice: 'click e4', confidence: 0.6 },
      { choice: 'done', goalMet: 0.95 },
    ]);
    const result = await run(decider, target);
    expect(target.actions).toEqual([{ kind: 'click', ref: 'e4' }]);
    expect(result.status).toBe('done');
  });

  it('keeps a plan only as far as the reversed list names the same steps', async () => {
    const target = new FakeTarget([page(URL, KEYPAD, '0')]);
    // Calculator, 2026-12-15: after `7 ×` the plan named `2` where `1` was right.
    const decider = new FakeDecider([
      {
        choice: 'click e1',
        plan: [
          ['click e6', 0.9],
          ['click e5', 0.7],
          ['click e4', 0.7],
        ],
        reversedPlan: [
          ['click e6', 0.8],
          ['click e4', 0.6],
        ],
      },
      { choice: 'done', goalMet: 0.95 },
    ]);
    const result = await run(decider, target);
    const reversed = decider.checked[0]?.questions ?? {};
    expect(Object.keys(reversed).filter((key) => key.startsWith('after_'))).toHaveLength(7);
    expect(target.actions).toEqual([
      { kind: 'click', ref: 'e1' },
      { kind: 'click', ref: 'e6' },
    ]);
    expect(result.trace.find((step) => step.action === 'click e1')?.note).toContain(
      'order check: click e5 after click e6, click e4 with the list reversed',
    );
  });

  it('is off with orderCheck false: one call per decision', async () => {
    const decider = new FakeDecider([
      { choice: 'click e1', confidence: 0.51, reversed: 'click e4' },
      { choice: 'done', goalMet: 0.95 },
    ]);
    const result = await run(decider, undefined, { orderCheck: false });
    expect(result.status).toBe('done');
    expect(decider.checked).toHaveLength(0);
  });
});

describe('written run: one schema answer writes the ordered presses, the engine replays them', () => {
  const turns: Turn[] = [
    { choice: 'click e1', confidence: 0.51, reversed: 'click e4', orderedRun: 0.9 },
    { choice: 'done', goalMet: 0.95 },
  ];

  it('asks ordered_run beside the decision and, when likely, writes the presses out and replays each through relocate', async () => {
    const target = new FakeTarget([page(URL, KEYPAD, '0')]);
    const decider = new FakeDecider(turns, undefined, {
      presses: ['click e4', 'click e5', 'click e6', 'click e1', 'click e7'],
    });
    const result = await run(decider, target);
    expect(decider.judged[0]?.questions['ordered_run']?.type).toBe('predicate');
    expect(decider.extracted).toHaveLength(1);
    const schema = decider.extracted[0]?.schema as {
      properties: { presses: { items: { enum: string[] } } };
    };
    // Each entry names the button it presses, so the answer cannot mix refs up (no double quote: strict outputs refuse it).
    expect(schema.properties.presses.items.enum).toEqual(
      KEYPAD.map((element) => `click ${element.ref} = click button '${element.label}', center`),
    );
    expect(decider.extracted[0]?.context).toContain('[e1]');
    // The near-tie (e1 / e4) is answered by the run, not pressed.
    expect(
      target.actions.map((action) => (action.kind === 'click' ? action.ref : action.kind)),
    ).toEqual(['e4', 'e5', 'e6', 'e1', 'e7']);
    expect(result.status).toBe('done');
    const planned = result.trace.filter((step) => step.planned);
    expect(planned.map((step) => step.planned?.index)).toEqual([2, 3, 4, 5]);
    expect(result.trace.find((step) => step.action === 'click e4')?.note).toContain(
      'written run: 5 presses from one answer',
    );
    expect(result.stats.plannedActions).toBe(4);
  });

  it('stops replaying when the page changes under the run', async () => {
    const changed = page(URL, [...KEYPAD, el('e8', { label: 'Sheet' })], '0');
    const target = new FakeTarget([page(URL, KEYPAD, '0'), changed]);
    const decider = new FakeDecider(turns, undefined, {
      presses: ['click e4', 'click e5', 'click e6'],
    });
    const result = await run(decider, target);
    expect(target.actions[0]).toEqual({ kind: 'click', ref: 'e4' });
    expect(target.actions).toHaveLength(1);
    expect(result.trace.map((step) => step.note ?? '').join('\n')).toContain(
      'plan ended: the page changed',
    );
  });

  it('stops before pressing when the run names a press that is not offered', async () => {
    const target = new FakeTarget([page(URL, KEYPAD, '0')]);
    const decider = new FakeDecider([turns[0] as Turn], undefined, {
      presses: ['click e4', 'click e99'],
    });
    const result = await run(decider, target);
    expect(target.actions).toEqual([]);
    expect(result.status).toBe('low_confidence');
    expect(result.reason).toBe('ordered_run_unwritten');
    expect(result.trace.map((step) => step.note ?? '').join('\n')).toContain(
      'no written run: the answer names a press that is not offered',
    );
  });

  it('stops before pressing when the schema answer fails: an ordered entry is not pressed one decision at a time', async () => {
    const target = new FakeTarget([page(URL, KEYPAD, '0')]);
    const decider = new FailingExtract([
      { choice: 'click e4', confidence: 0.6, orderedRun: 0.9 },
      { choice: 'done', goalMet: 0.95 },
    ]);
    const result = await run(decider, target);
    expect(target.actions).toEqual([]);
    expect(result.reason).toBe('ordered_run_unwritten');
    expect(decider.extracted).toHaveLength(1);
    expect(result.trace.at(-1)?.note).toContain(
      'no written run: the written answer failed (JEV_BAD_REQUEST',
    );
  });

  it('presses decided actions as before when ordered_run is low, and never asks for a written run', async () => {
    const target = new FakeTarget([page(URL, KEYPAD, '0')]);
    const decider = new FailingExtract([
      { choice: 'click e4', confidence: 0.6, orderedRun: 0.2 },
      { choice: 'done', goalMet: 0.95 },
    ]);
    const result = await run(decider, target);
    expect(target.actions).toEqual([{ kind: 'click', ref: 'e4' }]);
    expect(result.status).toBe('done');
    expect(decider.extracted).toHaveLength(0);
  });

  it('is not asked below a majority, nor for a page with fewer than two buttons', async () => {
    const decider = new FakeDecider(
      [
        { choice: 'click e4', confidence: 0.6, orderedRun: 0.3 },
        { choice: 'done', goalMet: 0.95 },
      ],
      undefined,
      { presses: ['click e4'] },
    );
    await run(decider);
    expect(decider.extracted).toHaveLength(0);
    const single = new FakeDecider([{ choice: 'click e1' }, { choice: 'done', goalMet: 0.95 }]);
    await run(single, new FakeTarget([page(URL, [el('e1')], '0')]));
    expect(single.judged[0]?.questions['ordered_run']).toBeUndefined();
  });
});
