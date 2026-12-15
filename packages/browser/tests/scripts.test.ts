import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runTask } from '../src/engine/task.js';
import { buildOffers } from '../src/engine/offers.js';
import {
  findStep,
  newLines,
  pruneSteps,
  scriptSteps,
  ScriptStore,
  startOf,
  type ScriptStep,
  type SiteScript,
} from '../src/engine/scripts.js';
import type { DecideMultiInput } from '../src/contracts.js';
import type { Decider } from '../src/engine/decider.js';
import type { Snapshot, SnapshotElement } from '../src/target.js';
import { el, FakeDecider, FakeTarget, page, saveShot, type Turn } from './helpers.js';

const START = 'https://shop.test/order';
const VALUE = 'Eval Tester';
const noSleep = (): Promise<void> => Promise.resolve();
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function store(): ScriptStore {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mb-scripts-'));
  dirs.push(dir);
  return new ScriptStore(dir);
}

const nameField = (value?: string): SnapshotElement =>
  el('e1', {
    role: 'textbox',
    tag: 'input',
    type: 'text',
    kind: 'fill',
    label: 'Customer name',
    ...(value ? { value } : {}),
  });
const button = (label = 'Place order'): SnapshotElement => el('e2', { label });

/** The order form: blank, then the name typed (a greeting line holds the value), then the order placed. */
const blank = (url = `${START}?run=1`, label?: string): Snapshot =>
  page(url, [nameField(), button(label)], 'Pizza order');
const typed = (url = `${START}?run=1`, label?: string): Snapshot =>
  page(url, [nameField(VALUE), button(label)], `Pizza order\nHello ${VALUE}\nName saved`);
const placed = (url = `${START}?run=1`, label?: string): Snapshot =>
  page(
    url,
    [nameField(VALUE), button(label)],
    `Pizza order\nHello ${VALUE}\nName saved\nOrder placed`,
  );

/** Answers the script pick (its one question is `script`) with `pick`; every other decision goes to `inner`. */
class PickingDecider implements Decider {
  readonly picks: DecideMultiInput[] = [];
  constructor(
    readonly inner: FakeDecider,
    private readonly pick: { readonly choice: string; readonly confidence: number } | null,
  ) {}
  judge(input: DecideMultiInput): ReturnType<Decider['judge']> {
    if (Object.keys(input.questions).includes('script')) {
      this.picks.push(input);
      const pick = this.pick ?? { choice: 'none', confidence: 0.9 };
      return Promise.resolve({
        success: true as const,
        answers: {
          script: {
            type: 'choice',
            choice: pick.choice,
            confidence: pick.confidence,
            probabilities: { [pick.choice]: pick.confidence },
          },
        },
      });
    }
    return this.inner.judge(input);
  }
  extract(input: Parameters<Decider['extract']>[0]): ReturnType<Decider['extract']> {
    return this.inner.extract(input);
  }
  probe(): ReturnType<Decider['probe']> {
    return this.inner.probe();
  }
}

function run(
  target: FakeTarget,
  decider: Decider,
  scripts: ScriptStore,
  startUrl = `${START}?run=1`,
  goal = `Fill the customer name with "${VALUE}" and place the order.`,
): ReturnType<typeof runTask> {
  return runTask(
    { target, decider, saveShot, sleep: noSleep, scripts },
    { goal, startUrl, values: { name: VALUE } },
  );
}

const decided: Turn[] = [
  { choice: 'type e1 name' },
  { choice: 'click e2' },
  { choice: 'done', goalMet: 0.95 },
];

async function recordOne(scripts: ScriptStore): Promise<SiteScript> {
  const target = new FakeTarget([blank(), typed(), placed()]);
  const result = await run(target, new PickingDecider(new FakeDecider(decided), null), scripts);
  expect(result.status).toBe('done');
  expect(result.script).toMatchObject({ use: 'saved', steps: 2 });
  const saved = scripts.forStart(START);
  expect(saved).toHaveLength(1);
  return saved[0] as SiteScript;
}

describe('site scripts: saving', () => {
  it('a done run is saved with value names only: no value text, no line that held a value', async () => {
    const scripts = store();
    const script = await recordOne(scripts);
    const file = readFileSync(
      path.join((scripts as unknown as { dir: string }).dir, 'shop.test.json'),
      'utf8',
    );
    expect(file).not.toContain(VALUE);
    expect(script.goal).toContain('the value "name"');
    expect(script.slots).toEqual(['name']);
    expect(script.start).toBe(START);
    expect(script.steps.map((step) => [step.kind, step.valueName])).toEqual([
      ['type', 'name'],
      ['click', undefined],
    ]);
    // "Hello Eval Tester" appeared after typing but holds the value: only "Name saved" is kept as the check.
    expect(script.steps[0]?.expect.shows).toEqual(['Name saved']);
    expect(script.steps[1]?.expect.shows).toEqual(['Order placed']);
  });

  it('newLines leaves out every line that carries a caller value', () => {
    expect(newLines('a', `a\nHi ${VALUE}\nb`, { name: VALUE })).toEqual(['b']);
  });

  it('a step after which the page did not change and that the run did again is left out', () => {
    const step = (kind: ScriptStep['kind'], name: string): Omit<ScriptStep, 'expect'> => ({
      kind,
      element: { role: 'radio', name, tag: 'input', type: 'radio' },
    });
    const kept = pruneSteps([
      { step: step('click', 'medium'), before: 'x', after: 'x' },
      { step: step('submit', 'name'), before: 'x', after: 'x' },
      { step: step('click', 'medium'), before: 'x', after: 'x' },
      { step: step('click', 'place order'), before: 'x', after: 'y' },
    ]);
    // The first Medium click repeated later is dropped; the unrepeated no-op submit stays.
    expect(kept.map((entry) => `${entry.step.kind} ${entry.step.element?.name ?? ''}`)).toEqual([
      'submit name',
      'click medium',
      'click place order',
    ]);
  });
});

describe('site scripts: finding a step', () => {
  const step: ScriptStep = {
    kind: 'click',
    element: { role: 'button', name: 'place order', tag: 'button', type: 'submit' },
    expect: { path: 'shop.test/order', shows: [] },
  };
  const offersOf = (elements: SnapshotElement[]): ReturnType<typeof buildOffers> =>
    buildOffers(page(START, elements), { values: {}, lastTyped: null, canGoBack: false });

  it('finds exactly one matching element', () => {
    const found = findStep(step, offersOf([button(), el('e3', { label: 'Cancel' })]));
    expect('offer' in found && found.offer.action).toBe('click e2');
  });

  it('two matches are a miss, and so is none', () => {
    const twice = findStep(step, offersOf([button(), el('e3', { label: 'Place order' })]));
    expect(twice).toEqual({ miss: expect.stringContaining('2 elements match') as unknown });
    const none = findStep(step, offersOf([el('e3', { label: 'Submit order' })]));
    expect(none).toEqual({ miss: expect.stringContaining('is not on the page') as unknown });
  });
});

describe('site scripts: replay and repair', () => {
  it('a picked script replays every step through its check, and the pick is asked beside the first decision', async () => {
    const scripts = store();
    await recordOne(scripts);
    const target = new FakeTarget([
      blank(`${START}?run=2`),
      typed(`${START}?run=2`),
      placed(`${START}?run=2`),
    ]);
    const name = scripts.forStart(START)[0]?.name ?? '';
    // The first next-action decision runs beside the pick; the replay drops it.
    const decider = new PickingDecider(new FakeDecider([{ choice: 'type e1 name' }]), {
      choice: name,
      confidence: 0.9,
    });
    const result = await run(target, decider, scripts, `${START}?run=2`);
    expect(result.status).toBe('done');
    expect(result.script).toMatchObject({ name, use: 'replayed', steps: 2 });
    expect(target.actions.filter((action) => action.kind !== 'navigate')).toEqual([
      { kind: 'type', ref: 'e1', text: VALUE },
      { kind: 'click', ref: 'e2' },
    ]);
    expect(decider.picks).toHaveLength(1);
    expect(decider.inner.judged).toHaveLength(1);
    expect(scripts.find(name)?.replays).toBe(1);
  });

  it('a step whose check fails leaves the rest to decisions', async () => {
    const scripts = store();
    await recordOne(scripts);
    const name = scripts.forStart(START)[0]?.name ?? '';
    const url = `${START}?run=3`;
    // After typing the page does not say "Name saved" this time.
    const silent = page(url, [nameField(VALUE), button()], 'Pizza order');
    const target = new FakeTarget([blank(url), silent, silent, placed(url)]);
    const decider = new PickingDecider(
      new FakeDecider([
        { choice: 'type e1 name' },
        { choice: 'click e2' },
        { choice: 'done', goalMet: 0.95 },
      ]),
      { choice: name, confidence: 0.9 },
    );
    const result = await run(target, decider, scripts, url);
    expect(result.status).toBe('done');
    expect(result.script).toMatchObject({
      use: 'repaired',
      miss: expect.stringContaining('step 1') as unknown,
    });
  });

  it('a step that is no longer on the page falls back to a decision and the run is saved over the script', async () => {
    const scripts = store();
    const before = await recordOne(scripts);
    const url = `${START}?run=4`;
    // The button was renamed: replay types the name, misses the click, and decisions finish the task.
    const target = new FakeTarget([
      blank(url, 'Submit order'),
      typed(url, 'Submit order'),
      typed(url, 'Submit order'),
      placed(url, 'Submit order'),
    ]);
    const decider = new PickingDecider(
      new FakeDecider([
        { choice: 'type e1 name' },
        { choice: 'click e2' },
        { choice: 'done', goalMet: 0.95 },
      ]),
      { choice: before.name, confidence: 0.9 },
    );
    const result = await run(target, decider, scripts, url);
    expect(result.status).toBe('done');
    expect(result.script).toMatchObject({
      name: before.name,
      use: 'repaired',
      miss: expect.stringContaining('step 2') as unknown,
    });
    const after = scripts.find(before.name);
    expect(after?.repairedAt).toEqual(expect.any(String));
    expect(after?.steps.at(-1)?.element?.name).toBe('submit order');
  });
});

describe('site scripts: the pick', () => {
  it('only scripts recorded from the same start address are candidates; with none no pick is asked', async () => {
    const scripts = store();
    await recordOne(scripts);
    const other = 'https://shop.test/checkout?run=5';
    const target = new FakeTarget([blank(other), typed(other), placed(other)]);
    const decider = new PickingDecider(new FakeDecider(decided), { choice: 'x', confidence: 1 });
    await run(target, decider, scripts, other);
    expect(decider.picks).toHaveLength(0);
    expect(startOf(other)).toBe('https://shop.test/checkout');
    expect(scripts.forStart('https://shop.test/checkout')).toHaveLength(1);
  });

  it("the pick reads each script's steps in plain words, with value names, options and numbers", async () => {
    const steps = scriptSteps({
      steps: [
        {
          kind: 'type',
          valueName: 'name',
          element: { role: 'textbox', name: 'customer name', tag: 'input', type: 'text' },
          expect: { path: '', shows: [] },
        },
        {
          kind: 'click',
          element: { role: 'radio', name: 'medium', tag: 'input', type: 'radio' },
          expect: { path: '', shows: [] },
        },
        {
          kind: 'select',
          optionValue: 'Express',
          element: { role: 'combobox', name: 'delivery', tag: 'select', type: '' },
          expect: { path: '', shows: [] },
        },
        {
          kind: 'set',
          value: 40,
          element: { role: 'slider', name: 'tip', tag: 'input', type: 'range' },
          expect: { path: '', shows: [] },
        },
      ],
    });
    expect(steps).toContain('the value "name"');
    expect(steps).toContain('medium');
    expect(steps).toContain('option "Express"');
    expect(steps).toContain('40');
    expect(steps.split('\n')).toHaveLength(4);

    const scripts = store();
    await recordOne(scripts);
    const url = `${START}?run=7`;
    const decider = new PickingDecider(new FakeDecider(decided), null);
    await run(new FakeTarget([blank(url), typed(url), placed(url)]), decider, scripts, url);
    const criteria = JSON.stringify(decider.picks[0]?.questions);
    expect(criteria).toContain('customer name');
    expect(criteria).toContain('place order');
    expect(criteria).not.toContain(VALUE);
  });

  it('a pick below 0.75 is not used: the decision in hand goes on', async () => {
    const scripts = store();
    const recorded = await recordOne(scripts);
    const url = `${START}?run=6`;
    const target = new FakeTarget([blank(url), typed(url), placed(url)]);
    const decider = new PickingDecider(new FakeDecider(decided), {
      choice: recorded.name,
      confidence: 0.7,
    });
    const result = await run(target, decider, scripts, url);
    expect(decider.picks).toHaveLength(1);
    expect(result.trace.some((step) => step.note?.startsWith('script '))).toBe(false);
    expect(decider.inner.judged).toHaveLength(3);
  });
});

describe('site scripts: a replay that ends done', () => {
  const goal = `Fill the customer name with "${VALUE}" and place the order.`;
  const flat = { type: 'object', properties: { status: { type: 'string' } } };
  async function replayWith(
    turns: Turn[],
    want: NonNullable<Parameters<typeof runTask>[1]['want']>,
    extractAnswer?: unknown,
  ): Promise<{ result: Awaited<ReturnType<typeof runTask>>; decider: PickingDecider }> {
    const scripts = store();
    const recorded = await recordOne(scripts);
    const url = `${START}?run=8`;
    const target = new FakeTarget([blank(url), typed(url), placed(url)]);
    const decider = new PickingDecider(new FakeDecider(turns, undefined, extractAnswer), {
      choice: recorded.name,
      confidence: 0.9,
    });
    const result = await runTask(
      { target, decider, saveShot, sleep: noSleep, scripts },
      { goal, startUrl: url, values: { name: VALUE }, want },
    );
    expect(result.status).toBe('done');
    return { result, decider };
  }

  it('with flat want.data it ends on one decision that reads the values as a decided run does, and returns want.text', async () => {
    const { result, decider } = await replayWith(
      [
        { choice: 'type e1 name' },
        { choice: 'done', goalMet: 0.95, values: [['Order placed', 0.9]] },
      ],
      { text: true, data: flat },
    );
    expect(result.script).toMatchObject({ use: 'replayed', steps: 2 });
    // The page's full text, read as a decided run reads it (FakeTarget.fullText).
    expect(result.text).toBe('full page text with the price 42 EUR');
    expect(result.data).toEqual({ status: 'Order placed' });
    expect(decider.inner.extracted).toHaveLength(0);
    // The decision beside the pick (dropped), then the ordinary one that confirms the replay and points at the value.
    expect(decider.inner.judged).toHaveLength(2);
    expect(Object.keys(decider.inner.judged[1]?.questions ?? {})).toEqual(
      expect.arrayContaining(['next_action', 'goal_met', 'value_1']),
    );
  });

  it('want.text alone and a schema the pointers cannot read end with no decision, as a decided run ends', async () => {
    const { result, decider } = await replayWith(
      [{ choice: 'type e1 name' }],
      {
        text: true,
        data: {
          type: 'object',
          properties: { items: { type: 'array', items: { type: 'string' } } },
        },
      },
      { items: ['Order placed'] },
    );
    expect(result.script).toMatchObject({ use: 'replayed' });
    // The page's full text, read as a decided run reads it (FakeTarget.fullText).
    expect(result.text).toBe('full page text with the price 42 EUR');
    expect(result.data).toEqual({ items: ['Order placed'] });
    expect(decider.inner.extracted).toHaveLength(1);
    expect(decider.inner.judged).toHaveLength(1);
  });

  it('a confirming decision that acts again makes the run a repair, saved over the script', async () => {
    const { result } = await replayWith(
      [
        { choice: 'type e1 name' },
        { choice: 'click e2' },
        { choice: 'done', goalMet: 0.95, values: [['Order placed', 0.9]] },
      ],
      { data: flat },
    );
    expect(result.script).toMatchObject({
      use: 'repaired',
      miss: 'the decision after the replay acted again',
    });
  });
});

describe('site scripts: no caller value in a stored or listed goal', () => {
  it('a goal that carries a value, quoted or not, is kept and named without it', async () => {
    const scripts = store();
    const url = `${START}?run=9`;
    const target = new FakeTarget([blank(url), typed(url), placed(url)]);
    await run(
      target,
      new PickingDecider(new FakeDecider(decided), null),
      scripts,
      url,
      `Type ${VALUE} as the customer name and place the order.`,
    );
    const [script] = scripts.forStart(START);
    expect(script?.goal).not.toContain(VALUE);
    expect(script?.goal).toContain('the value "name"');
    expect(script?.name.toLowerCase()).not.toContain('eval');
    expect(script?.name.toLowerCase()).not.toContain('tester');
    expect(JSON.stringify(scripts.forSite('shop.test'))).not.toContain(VALUE);
  });
});
