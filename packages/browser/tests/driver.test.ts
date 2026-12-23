/**
 * Gemini Live as the one that chooses the steps (src/engine/driver.ts): its calls go through the same guards as a
 * decided action, each on the page it was chosen from, and the decision model goes on when the line fails.
 */
import { describe, expect, it } from 'vitest';
import { BrowserService } from '../src/capabilities.js';
import type { RuntimeExecuteFn } from '../src/contracts.js';
import {
  createHostDriver,
  type Drive,
  type DriveMessage,
  type Driver,
  type DriveSetup,
  type DriveTurn,
} from '../src/engine/driver.js';
import { emptyFields, fits } from '../src/engine/schema.js';
import { runTask, type EngineDeps } from '../src/engine/task.js';
import { el, FakeDecider, FakeTarget, page, saveShot } from './helpers.js';

const URL = 'https://shop.example.com/products';
const noSleep = (): Promise<void> => Promise.resolve();
const NULLABLE = { type: 'object', properties: { price: { type: ['number', 'null'] } } };
const PRICE = { type: 'object', properties: { price: { type: 'number' } }, required: ['price'] };

type Call = readonly [name: string, args?: Record<string, unknown>];
type Turn =
  | readonly Call[]
  | { readonly calls: readonly Call[]; readonly early: true }
  | string
  | Error;

/** Answers each message with the next turn: calls, words, or a line that drops. */
class FakeDrive implements Driver, Drive {
  setup: DriveSetup | undefined;
  readonly sent: DriveMessage[] = [];
  closed = 0;
  private ids = 0;
  constructor(
    private readonly turns: Turn[],
    private readonly refuse?: Error,
  ) {}
  open(setup: DriveSetup): Promise<Drive> {
    this.setup = setup;
    return this.refuse ? Promise.reject(this.refuse) : Promise.resolve(this);
  }
  next(message: DriveMessage): Promise<DriveTurn> {
    const turn = this.turns[this.sent.length];
    this.sent.push(message);
    if (turn === undefined) return Promise.reject(new Error('no more turns'));
    if (turn instanceof Error) return Promise.reject(turn);
    if (typeof turn === 'string') return Promise.resolve({ calls: [], said: turn });
    const early = 'early' in turn;
    const calls = early ? turn.calls : turn;
    return Promise.resolve({
      calls: calls.map(([name, args = {}]) => ({ id: `c${String((this.ids += 1))}`, name, args })),
      ...(early ? { early } : {}),
    });
  }
  close(): Promise<void> {
    this.closed += 1;
    return Promise.resolve();
  }
}

const finish = (args: Record<string, unknown> = {}): Call => [
  'finish',
  { done: true, answer: 'It is done.', ...args },
];
const field = el('e1', {
  kind: 'fill',
  tag: 'input',
  type: 'text',
  role: 'textbox',
  label: 'Name',
});

function run(
  target: FakeTarget,
  driver: FakeDrive,
  input: Parameters<typeof runTask>[1],
  extra: Partial<EngineDeps> & { decider?: FakeDecider } = {},
): ReturnType<typeof runTask> {
  return runTask(
    {
      target,
      driver,
      decider: new FakeDecider([{ choice: 'done', goalMet: 0.95 }]),
      saveShot,
      sleep: noSleep,
      ...extra,
    },
    input,
  );
}

describe('a task Gemini Live drives', () => {
  it('sends the goal and the page, then the page as each result, and asks the decision model only about the end', async () => {
    const target = new FakeTarget([page(URL, [el('e1')]), page(`${URL}/1`, [el('e2')])]);
    const drive = new FakeDrive([[['click', { ref: 'p1e1' }]], [finish({ data: { price: 42 } })]]);
    const decider = new FakeDecider([{ choice: 'done', goalMet: 0.95 }]);
    const result = await run(
      target,
      drive,
      { goal: 'get the price', startUrl: URL, want: { data: PRICE } },
      { decider },
    );
    expect(result).toMatchObject({ status: 'done', data: { price: 42 }, answer: 'It is done.' });
    expect(result.stats).toMatchObject({ driver: 'gemini-4-live', steps: 1, decisions: 3 });
    expect(decider.judged.map(({ questions }) => Object.keys(questions))).toEqual([
      ['goal_met', 'claim_shown'],
    ]);
    expect([decider.triaged, decider.extracted]).toEqual([[], []]);
    expect(drive.sent[0]?.text).toContain('Goal: get the price');
    expect(drive.sent[0]?.picture).toBe('AAAA');
    expect(drive.sent[1]?.results).toHaveLength(1);
    expect(drive.sent[1]?.results?.[0]).toMatchObject({
      id: 'c1',
      name: 'click',
      result: { ok: true },
      picture: 'AAAA',
    });
    expect(String(drive.sent[1]?.results?.[0]?.result['page'])).toContain(`${URL}/1`);
    expect(result.trace.map(({ action, outcome }) => [action, outcome])).toEqual([
      [`navigate ${URL}`, 'ok'],
      ['click e1', 'ok'],
      ['done', 'stop'],
      ['read values', 'ok'],
    ]);
    await Promise.resolve();
    expect(drive.closed).toBe(1);
  });

  it('extracts the data when what came with finish does not fit the schema', async () => {
    const decider = new FakeDecider([{ choice: 'done', goalMet: 0.95 }], undefined, {
      data: { price: 42 },
    });
    const drive = new FakeDrive([[finish({ data: { price: 'forty-two' } })]]);
    const result = await run(
      new FakeTarget([page(URL, [el('e1')])]),
      drive,
      { goal: 'get the price', want: { data: PRICE } },
      { decider },
    );
    expect(result).toMatchObject({ status: 'done', data: { price: 42 } });
    expect(decider.extracted).toHaveLength(1);
  });

  it('sends no picture without vision', async () => {
    const drive = new FakeDrive([[['click', { ref: 'p1e1' }]], [finish()]]);
    const target = new FakeTarget([page(URL, [el('e1')])]);
    await run(target, drive, { goal: 'press it', vision: false });
    expect(JSON.stringify(drive.sent)).not.toContain('picture');
    expect(target.shots).toEqual([]);
  });

  it('types a value by its name and never shows it the text', async () => {
    const filled = { ...field, value: 'Eval Tester' };
    const target = new FakeTarget([
      page(URL, [field]),
      page(URL, [filled, el('e2', { label: 'Hello Eval Tester' })]),
    ]);
    const drive = new FakeDrive([
      [['type', { ref: 'p1e1', value: 'name' }]],
      [finish({ answer: 'Filled in ⟨value name⟩.' })],
    ]);
    const result = await run(target, drive, {
      goal: 'fill in the value "name"',
      values: { name: 'Eval Tester' },
    });
    expect(target.actions).toEqual([{ kind: 'type', ref: 'e1', text: 'Eval Tester' }]);
    expect(JSON.stringify([drive.setup, drive.sent])).not.toContain('Eval Tester');
    expect(JSON.stringify(drive.sent)).toContain('⟨value name⟩');
    expect(result.answer).toBe('Filled in Eval Tester.');
  });

  it('is told once of a supplied value it can still type before a missing one ends the task', async () => {
    const need: Call = ['need_value', { what: 'A name.' }];
    const input = { goal: 'fill in the value "name"', values: { name: 'Eval Tester' } };
    const drive = new FakeDrive([[need], [['type', { ref: 'p2e1', value: 'name' }]], [finish()]]);
    const target = new FakeTarget([page(URL, [field])]);
    expect((await run(target, drive, input)).status).toBe('done');
    expect(String(drive.sent[1]?.results?.[0]?.result['error'])).toContain('by name: name');
    const again = await run(
      new FakeTarget([page(URL, [field])]),
      new FakeDrive([[need], [need]]),
      input,
    );
    expect(again).toMatchObject({ status: 'needs_input', answer: 'A name.' });
  });

  it('refuses an element the page does not have, and says so', async () => {
    const target = new FakeTarget([page(URL, [el('e1')])]);
    const drive = new FakeDrive([[['click', { ref: 'p1e9' }]], [finish()]]);
    expect((await run(target, drive, { goal: 'press it' })).status).toBe('done');
    expect(target.actions).toEqual([]);
    expect(drive.sent[1]?.results?.[0]?.result).toMatchObject({ ok: false });
  });

  it('asks again for an answer with its own thoughts in it', async () => {
    const drive = new FakeDrive([
      [finish({ answer: 'It costs<ctrl94>thought\nI will call finish.<ctrl95> 42.' })],
      [finish({ answer: 'It costs 42.' })],
    ]);
    const target = new FakeTarget([page(URL, [el('e1')])]);
    expect(await run(target, drive, { goal: 'get the price' })).toMatchObject({
      status: 'done',
      answer: 'It costs 42.',
    });
  });

  it('stops at the same guards as a decided action', async () => {
    const away = el('e1', { tag: 'a', role: 'link', href: 'https://elsewhere.example.org/' });
    const target = new FakeTarget([page(URL, [away])]);
    const result = await run(target, new FakeDrive([[['click', { ref: 'p1e1' }]]]), {
      goal: 'open it',
    });
    expect(result).toMatchObject({ status: 'needs_owner', reason: 'owner_must_decide' });
    expect(target.actions).toEqual([]);
  });

  it.each([
    [['ask_owner', { why: 'Sign in first.' }], 'needs_owner', 'decision_needed', 'Sign in first.'],
    [
      ['need_value', { what: 'A phone number.' }],
      'needs_input',
      'value_not_supplied',
      'A phone number.',
    ],
    [
      ['finish', { done: false, answer: 'It is sold out.' }],
      'blocked',
      'no_progress_possible',
      'It is sold out.',
    ],
  ] as const)('ends on %s', async (call, status, reason, answer) => {
    const result = await run(new FakeTarget([page(URL, [el('e1')])]), new FakeDrive([[call]]), {
      goal: 'buy it',
    });
    expect(result).toMatchObject({ status, reason, answer });
  });
});

describe('several calls in one message', () => {
  it('run in order, each on a fresh page', async () => {
    const target = new FakeTarget([page(URL, [field, el('e2')])]);
    const drive = new FakeDrive([
      [
        ['type', { ref: 'p1e1', value: 'name' }],
        ['submit', { ref: 'p1e1' }],
      ],
      [finish()],
    ]);
    const result = await run(target, drive, { goal: 'fill in', values: { name: 'Ann Lee' } });
    expect(target.actions.map(({ kind }) => kind)).toEqual(['type', 'submit']);
    expect(drive.sent[1]?.results?.map(({ result: { ok } }) => ok)).toEqual([true, true]);
    expect(result.stats.plannedActions).toBe(1);
  });

  it('are not done once one has opened another page', async () => {
    const target = new FakeTarget([page(URL, [el('e1'), el('e2')])], () => ({
      ok: true,
      navigated: true,
    }));
    const drive = new FakeDrive([
      [
        ['click', { ref: 'p1e1' }],
        ['click', { ref: 'p1e2' }],
      ],
      [finish()],
    ]);
    await run(target, drive, { goal: 'press them' });
    expect(target.actions).toEqual([{ kind: 'click', ref: 'e1' }]);
    expect(drive.sent[1]?.results?.map(({ result: { ok } }) => ok)).toEqual([true, false]);
  });

  it('do not end the task before the page they changed was read', async () => {
    const drive = new FakeDrive([[['click', { ref: 'p1e1' }], finish()], [finish()]]);
    const result = await run(new FakeTarget([page(URL, [el('e1')])]), drive, { goal: 'press it' });
    expect(result.status).toBe('done');
    expect(drive.sent).toHaveLength(2);
  });

  it('made before the page was read mean the element of the page before, not the ref', async () => {
    const save = el('e2', { node: 'save', label: 'Save' });
    const other = el('e2', { node: 'delete', label: 'Delete' });
    const target = new FakeTarget([
      page(URL, [el('e1'), save]),
      page(`${URL}/1`, [el('e1'), other]),
    ]);
    const drive = new FakeDrive([
      [['click', { ref: 'p1e1' }]],
      { calls: [['click', { ref: 'p1e2' }]], early: true },
      [finish()],
    ]);
    await run(target, drive, { goal: 'save it' });
    expect(target.actions).toEqual([{ kind: 'click', ref: 'e1' }]);
    expect(drive.sent[2]?.results?.[0]?.result).toMatchObject({ ok: false });
  });

  it('with a ref of an earlier page mean its element, also when nothing says they came late', async () => {
    const save = el('e2', { node: 'save', label: 'Save' });
    const other = el('e2', { node: 'delete', label: 'Delete' });
    const target = new FakeTarget([
      page(URL, [el('e1'), save]),
      page(`${URL}/1`, [el('e1'), other]),
    ]);
    const drive = new FakeDrive([
      [['click', { ref: 'p1e1' }]],
      [['click', { ref: 'p1e2' }]],
      [finish()],
    ]);
    await run(target, drive, { goal: 'save it' });
    expect(target.actions).toEqual([{ kind: 'click', ref: 'e1' }]);
    expect(drive.sent[2]?.results?.[0]?.result).toMatchObject({ ok: false });
    expect(String(drive.sent[2]?.results?.[0]?.result['page'])).toContain('p3e2 ');
  });

  it('do not finish the task, and are answered, when they came early', async () => {
    const drive = new FakeDrive([
      [['click', { ref: 'p1e1' }]],
      { calls: [finish({ answer: 'Too soon.' })], early: true },
      [finish({ answer: 'Read it.' })],
    ]);
    const target = new FakeTarget([page(URL, [el('e1')])]);
    expect((await run(target, drive, { goal: 'press it' })).answer).toBe('Read it.');
    expect(drive.sent[2]?.results?.[0]).toMatchObject({ id: 'c2', result: { ok: false } });
  });

  it('are not done when they were made before a failure was read', async () => {
    const target = new FakeTarget([page(URL, [el('e1'), el('e2')])]);
    const drive = new FakeDrive([
      [['click', { ref: 'p1e9' }]],
      { calls: [['click', { ref: 'p1e2' }]], early: true },
      [['click', { ref: 'p3e1' }]],
      [finish()],
    ]);
    await run(target, drive, { goal: 'press them' });
    expect(target.actions).toEqual([{ kind: 'click', ref: 'e1' }]);
  });
});

describe('the ref of an element', () => {
  const keys = [el('e1', { label: '4' }), el('e2', { label: '5' })];

  it('names its page in the text and in the picture', async () => {
    const target = new FakeTarget([page(URL, keys)]);
    const drive = new FakeDrive([[['click', { ref: 'e1' }]], [finish()]]);
    await run(target, drive, { goal: 'press 4' });
    expect(drive.sent[0]?.text).toContain('p1e1 ');
    expect(target.shots[0]?.marks?.map(({ ref }) => ref)).toEqual(['p1e1', 'p1e2']);
    expect(target.actions).toEqual([]);
  });

  it('is not used when the name beside it is another element', async () => {
    const target = new FakeTarget([page(URL, keys)]);
    const drive = new FakeDrive([
      [['click', { element: '4', ref: 'p1e2' }]],
      [['click', { element: '4', ref: 'p2e1' }]],
      [finish()],
    ]);
    await run(target, drive, { goal: 'press 4' });
    expect(target.actions).toEqual([{ kind: 'click', ref: 'e1' }]);
    expect(drive.sent[1]?.results?.[0]?.result).toMatchObject({ ok: false });
  });

  it('is used when the name is only told in other words', async () => {
    const target = new FakeTarget([page(URL, keys)]);
    const drive = new FakeDrive([[['click', { element: 'the four', ref: 'p1e1' }]], [finish()]]);
    await run(target, drive, { goal: 'press 4' });
    expect(target.actions).toEqual([{ kind: 'click', ref: 'e1' }]);
  });
});

describe('a turn that ends in words', () => {
  const END = { answer: 'It costs 42.', data: { price: 42 } };
  const said = (goalMet: number, end: unknown = END): FakeDecider =>
    new FakeDecider([{ choice: 'done', goalMet }], undefined, end);
  const shop = (): FakeTarget => new FakeTarget([page(URL, [el('e1')])]);
  const WANTED = { goal: 'get the price', want: { data: PRICE } };

  it('ends the task when the decision model says the goal is met', async () => {
    const decider = said(0.9);
    const drive = new FakeDrive([[['click', { ref: 'p1e1' }]], 'It costs']);
    const result = await run(shop(), drive, WANTED, { decider });
    expect(result).toMatchObject({ status: 'done', ...END });
    expect(result.stats).toMatchObject({ driver: 'gemini-4-live', unusedCalls: 0 });
    expect(Object.keys(decider.judged[0]?.questions ?? {})).toEqual(['goal_met']);
    expect(decider.judged[0]?.state).toContain('full page text with the price 42 EUR');
    expect(decider.extracted).toHaveLength(1);
    expect(drive.sent).toHaveLength(2);
    expect(result.trace.map(({ note }) => note ?? '').join()).toContain('goal_met 0.90');
  });

  it('gives an answer when no data was asked for', async () => {
    const decider = said(0.9, { answer: 'It is pressed.' });
    const result = await run(shop(), new FakeDrive(['It is']), { goal: 'press it' }, { decider });
    expect(result).toMatchObject({ status: 'done', answer: 'It is pressed.' });
  });

  it('goes on when the goal is not met, asked about once in a row', async () => {
    const decider = new FakeDecider([
      { choice: 'done', goalMet: 0.1 },
      { choice: 'done', goalMet: 0.95 },
    ]);
    const target = shop();
    const drive = new FakeDrive([
      'I will',
      'Now I',
      [['click', { ref: 'p3e1' }]],
      [finish({ answer: 'Pressed.' })],
    ]);
    const result = await run(target, drive, { goal: 'press it' }, { decider });
    expect(result).toMatchObject({ status: 'done', answer: 'Pressed.' });
    expect(target.actions).toEqual([{ kind: 'click', ref: 'e1' }]);
    expect(decider.judged).toHaveLength(2);
    expect(result.stats.unusedCalls).toBe(1);
  });

  it('goes on when the decision model does not answer', async () => {
    const decider = said(0.9);
    const judge = decider.judge.bind(decider);
    let asked = 0;
    decider.judge = (input) =>
      (asked += 1) === 1 ? Promise.reject(new Error('no model')) : judge(input);
    const drive = new FakeDrive(['It is', [finish()]]);
    const result = await run(shop(), drive, { goal: 'press it' }, { decider });
    expect(result).toMatchObject({ status: 'done', answer: 'It is done.' });
    expect(result.stats.driver).toBe('gemini-4-live');
  });

  const BLANK = { answer: '', data: { price: null } };

  it('does not end with an extract that failed, came back blank or is not on the page: finish hands it over', async () => {
    const right = { choice: 'done', goalMet: 0.9 };
    const failing = said(0.9);
    failing.extract = () => Promise.reject(new Error('refused'));
    for (const decider of [
      failing,
      new FakeDecider([{ ...right, emptyShown: 1 }, right], undefined, BLANK),
      new FakeDecider([{ ...right, claimShown: 0.1 }, right], undefined, END),
    ]) {
      const drive = new FakeDrive(['It costs', [finish({ data: { price: 42 } })]]);
      const result = await run(shop(), drive, WANTED, { decider });
      expect(result).toMatchObject({ status: 'done', data: { price: 42 }, answer: 'It is done.' });
      expect(drive.sent).toHaveLength(2);
    }
  });

  it('is not done when finish leaves blank what the page shows too', async () => {
    const wanted = { goal: 'get the price', want: { data: NULLABLE } };
    const decider = new FakeDecider(
      [{ choice: 'done', goalMet: 0.9, emptyShown: 1 }],
      undefined,
      BLANK,
    );
    const blank = finish({ data: { price: null } });
    const result = await run(shop(), new FakeDrive(['It', [blank], [blank]]), wanted, { decider });
    expect(result).toMatchObject({ status: 'low_confidence', reason: 'done_not_confirmed' });
    expect(result.data).toBeUndefined();
  });

  it('ends with a field that is rightly empty, asked about by its name', async () => {
    const data = { price: 42, discount: '' };
    const decider = said(0.9, { answer: 'It costs 42.', data });
    const result = await run(shop(), new FakeDrive(['It costs']), WANTED, { decider });
    expect(result).toMatchObject({ status: 'done', data });
    const asked = decider.held[0]?.questions ?? {};
    expect(Object.keys(asked)).toEqual(['claim_shown', 'empty_1']);
    expect(asked['claim_shown']?.instructions).toContain(
      '{"answer":"It costs 42.","data":{"price":42}}',
    );
    expect(asked['empty_1']?.instructions).toContain('"discount"');
  });

  it('gives nothing from another site', async () => {
    const away = page('https://elsewhere.example.org/', [el('e1')]);
    const target = new FakeTarget([page(URL, [el('e1')]), away]);
    const drive = new FakeDrive([[['click', { ref: 'p1e1' }]], 'It costs']);
    const result = await run(target, drive, WANTED, { decider: said(0.9) });
    expect(result.status).toBe('needs_owner');
    expect([result.data, result.answer]).toEqual([undefined, undefined]);
  });
});

describe('finish with done true', () => {
  const sum = (display: string): FakeTarget => new FakeTarget([page(URL, [el('e1')], display)]);
  const said = finish({ answer: 'The display shows 97.25.' });
  const goal = 'add 49.43 and 47.82, and give the result the display shows';

  it('is refused while the page does not show the answer, also a right one, and taken once it does', async () => {
    const decider = new FakeDecider([
      { choice: 'done', goalMet: 0 },
      { choice: 'done', goalMet: 0.95 },
    ]);
    const target = sum('0');
    const drive = new FakeDrive([[said], [['click', { ref: 'p2e1' }]], [said]]);
    const result = await run(target, drive, { goal }, { decider });
    expect(result).toMatchObject({ status: 'done', answer: 'The display shows 97.25.' });
    expect(target.actions).toEqual([{ kind: 'click', ref: 'e1' }]);
    const refused = drive.sent[1]?.results?.[0]?.result;
    expect(refused).toMatchObject({ ok: false });
    expect(String(refused?.['page'])).toContain('p2e1 ');
    expect(result.trace.map(({ note }) => note ?? '').join()).toContain(
      'not the end: goal_met 0.00',
    );
  });

  it('is refused when the goal is met but the page does not show all it says', async () => {
    const decider = new FakeDecider([
      { choice: 'done', goalMet: 0.95, claimShown: 0.1 },
      { choice: 'done', goalMet: 0.95 },
    ]);
    const drive = new FakeDrive([[finish({ answer: 'It is 97.25, from 2003.' })], [said]]);
    const result = await run(sum('97.25'), drive, { goal }, { decider });
    expect(result).toMatchObject({ status: 'done', answer: 'The display shows 97.25.' });
    expect(drive.sent[1]?.results?.[0]?.result).toMatchObject({ ok: false });
  });

  it('is asked about with its answer and its data as a claim, the values masked', async () => {
    const decider = new FakeDecider([{ choice: 'done', goalMet: 0.95 }]);
    const drive = new FakeDrive([[finish({ answer: 'Ann Lee pays 42.', data: { price: 42 } })]]);
    await run(
      sum('42'),
      drive,
      { goal, want: { data: PRICE }, values: { name: 'Ann Lee' } },
      { decider },
    );
    const asked = decider.judged[0]?.questions['claim_shown']?.instructions ?? '';
    expect(asked).toContain('{"answer":"⟨value name⟩ pays 42.","data":{"price":42}}');
  });

  it('refused again and again ends the task unconfirmed, whatever was done in between', async () => {
    const decider = new FakeDecider([{ choice: 'done', goalMet: 0.1 }]);
    const click: Call = ['click', { ref: 'p2e1' }];
    const drive = new FakeDrive([[said], [click], [said], [said]]);
    const result = await run(sum('0'), drive, { goal }, { decider });
    expect(result).toMatchObject({ status: 'low_confidence', reason: 'done_not_confirmed' });
    expect(decider.judged).toHaveLength(3);
  });

  it('says it is not confirmed when no decision model answers', async () => {
    const decider = new FakeDecider([], new Error('no model'));
    const result = await run(sum('97.25'), new FakeDrive([[said]]), { goal }, { decider });
    expect(result).toMatchObject({
      status: 'low_confidence',
      reason: 'done_not_confirmed',
      answer: 'The display shows 97.25.',
    });
    expect(result.trace.at(-1)?.note).toContain('not confirmed');
  });
});

describe('an end on what earlier pages showed', () => {
  /** Unlike the plain fake, its full text is the text of the page it is on. */
  const reading = (...pages: readonly (readonly [url: string, text: string])[]): FakeTarget => {
    const all = pages.map(([url, text]) => page(url, [el('e1')], text));
    const target = new FakeTarget(all);
    target.fullText = () =>
      Promise.resolve(all[Math.min(target.snapshots, all.length) - 1]?.text ?? '');
    return target;
  };
  const click = (at: number): readonly Call[] => [['click', { ref: `p${String(at)}e1` }]];
  const goal = 'give the price of both books';
  const EARLIER = 'Earlier pages of this task';

  it('gets them apart from the page as it is now, the extract too', async () => {
    const decider = new FakeDecider([{ choice: 'done', goalMet: 0.95 }], undefined, {
      answer: '5 and 7.',
    });
    const target = reading([URL, 'first costs 5'], [`${URL}/2`, 'second costs 7']);
    const result = await run(target, new FakeDrive([click(1), 'They']), { goal }, { decider });
    expect(result).toMatchObject({ status: 'done', answer: '5 and 7.' });
    const [now, earlier] = String(decider.judged[0]?.state).split(EARLIER);
    expect(now).toContain('second costs 7');
    expect(now).not.toContain('first costs 5');
    expect(earlier).toContain('first costs 5');
    expect(earlier).not.toContain('second costs 7');
    expect(decider.judged[0]?.questions['goal_met']?.instructions).toContain('earlier page');
    expect(String(decider.held[0]?.state)).toContain('first costs 5');
    expect(String(decider.extracted[0]?.context)).toContain('first costs 5');
  });

  it.each([
    ['is taken when the goal had it read before the change', 0.1, 'done'],
    ['is refused when the goal asks for what is shown at the end', 0.95, 'low_confidence'],
  ])('what the page itself no longer shows %s', async (_name, atTheEnd, status) => {
    const no = { choice: 'done', goalMet: 0 };
    const yes = { choice: 'done', goalMet: 0.95, atTheEnd };
    const decider = new FakeDecider([no, yes, no, yes, no, yes]);
    const said = finish({ answer: '97.25' });
    const drive = new FakeDrive([click(1), [said], [said], [said]]);
    const result = await run(reading([URL, '97.25'], [URL, '0']), drive, { goal }, { decider });
    expect(result.status).toBe(status);
    expect(String(decider.judged[0]?.state)).not.toContain(EARLIER);
    expect(String(decider.judged[1]?.state)).toContain('no longer shown there');
  });
});

describe('when Gemini cannot drive', () => {
  const decided = (): FakeDecider =>
    new FakeDecider([{ choice: 'click e1' }, { choice: 'done', goalMet: 0.95 }]);

  it.each([
    ['the line cannot be opened', new FakeDrive([], new Error('not offered')), decided()],
    ['the line drops', new FakeDrive([new Error('the line dropped')]), decided()],
    [
      'it only talks',
      new FakeDrive(['Let me see.', 'I think so.', 'Yes.']),
      // Its first words are asked about: the goal is not met.
      new FakeDecider([
        { choice: 'done' },
        { choice: 'click e1' },
        { choice: 'done', goalMet: 0.95 },
      ]),
    ],
  ])('%s: the decision model goes on', async (_name, drive, decider) => {
    const target = new FakeTarget([page(URL, [el('e1')])]);
    const result = await run(target, drive, { goal: 'press it' }, { decider });
    expect(result.status).toBe('done');
    expect(result.stats.driver).toBe('decisions');
    expect(target.actions).toEqual([{ kind: 'click', ref: 'e1' }]);
    expect(result.trace.filter(({ action }) => action === 'driver')).toHaveLength(1);
  });

  it('keeps what was done before the line dropped', async () => {
    const target = new FakeTarget([page(URL, [el('e1'), el('e2')])]);
    const decider = new FakeDecider([{ choice: 'done', goalMet: 0.95 }]);
    const drive = new FakeDrive([[['click', { ref: 'p1e2' }]], new Error('the line dropped')]);
    const result = await run(target, drive, { goal: 'press it' }, { decider });
    expect(result.stats).toMatchObject({ driver: 'decisions', steps: 1 });
    expect(decider.judged[0]?.state).toContain('click e2');
  });

  it('a cancel ends the task while it is choosing, and closes the line', async () => {
    const controller = new AbortController();
    const drive = new FakeDrive([]);
    drive.next = () => {
      controller.abort();
      return new Promise(() => undefined);
    };
    const target = new FakeTarget([page(URL, [el('e1')])]);
    const result = await run(target, drive, { goal: 'press it' }, { signal: controller.signal });
    expect(result.status).toBe('cancelled');
    expect(target.actions).toEqual([]);
    expect(drive.closed).toBe(1);
  });
});

describe('the drive through the host', () => {
  it('opens, asks and closes as the caller, and turns a refusal into an error', async () => {
    const asked: { target: string; input: unknown; caller: unknown }[] = [];
    const execute: RuntimeExecuteFn = (request, context) => {
      asked.push({ target: request.target, input: request.input, caller: context?.principal.id });
      const output =
        request.target === 'live.drive.next'
          ? { ok: false, error: 'The line to the model dropped.', closed: true }
          : { ok: true, driveId: 'd1' };
      return Promise.resolve({ protocolVersion: '1.0.0', status: 'success', result: { output } });
    };
    const caller = { principal: { id: 'ann', kind: 'agent' } };
    const drive = await createHostDriver(execute, caller).open({
      instructions: 'drive',
      tools: [],
    });
    await expect(drive.next({ text: 'go' })).rejects.toThrow('The line to the model dropped.');
    await drive.close();
    expect(asked).toEqual([
      { target: 'live.drive.open', input: { instructions: 'drive', tools: [] }, caller: 'ann' },
      { target: 'live.drive.next', input: { driveId: 'd1', text: 'go' }, caller: 'ann' },
      { target: 'live.drive.close', input: { driveId: 'd1' }, caller: 'ann' },
    ]);
  });

  it('is not asked for when the configuration says decisions', async () => {
    const targets: string[] = [];
    const service = new BrowserService(
      () =>
        ({
          ...new FakeDecider([]),
          probe: () => Promise.resolve({ available: false, detail: 'none' }),
        }) as never,
      { driver: 'decisions' },
      undefined,
      {},
      (request) => {
        targets.push(request.target);
        return Promise.resolve({ protocolVersion: '1.0.0', status: 'not_found' });
      },
    );
    const { output } = await service.invoke('browser.task', {
      goal: 'open the shop',
      on: 'managed',
    });
    expect(output).toMatchObject({ status: 'decisions_unavailable' });
    expect(targets).toEqual([]);
    await service.dispose();
  });
});

describe('fits: the data against its schema', () => {
  const list = { type: 'array', items: { type: 'string' }, minItems: 1 };
  it.each([
    [PRICE, { price: 1.5 }, true],
    [PRICE, { price: '1.5' }, false],
    [PRICE, {}, false],
    [{ ...PRICE, additionalProperties: false }, { price: 1, extra: 1 }, false],
    [{ type: ['string', 'null'] }, null, true],
    [{ type: 'integer' }, 1.5, false],
    [{ enum: ['a', 'b'] }, 'c', false],
    [list, ['a'], true],
    [list, [], false],
    [{ anyOf: [{ type: 'number' }, list] }, ['a'], true],
    // Nothing to check it by, or a rule this check does not know: the extract reads the page.
    [{ type: 'object' }, {}, false],
    [{ type: 'string', pattern: '^a' }, 'a', false],
  ])('%j and %j: %s', (schema, value, expected) => {
    expect(fits(schema, value)).toBe(expected);
  });
});

describe('the empty fields of a result', () => {
  const books = { type: 'object', properties: { books: { type: 'array', items: PRICE } } };
  it.each([
    [PRICE, { price: 0 }, []],
    [PRICE, { price: null }, ['price']],
    [PRICE, { price: 1, by: ' ' }, ['by']],
    [PRICE, {}, ['price']],
    [books, { books: [] }, ['books']],
    [books, { books: [{ price: 1 }, {}] }, ['books[1].price']],
    [undefined, null, ['result']],
  ])('%j and %j: %j', (schema, value, expected) => {
    expect(emptyFields(schema, value)).toEqual(expected);
  });
});

describe('the extract of a task the decision model drives', () => {
  const WANTED = { goal: 'get the price', want: { data: PRICE } };
  const BLANK = { price: null };
  const decide = async (
    emptyShown: number,
    ...reads: readonly unknown[]
  ): Promise<{ result: Awaited<ReturnType<typeof runTask>>; decider: FakeDecider }> => {
    const decider = new FakeDecider([{ choice: 'done', goalMet: 0.95, emptyShown }]);
    let asked = 0;
    decider.extract = () => {
      asked += 1;
      return Promise.resolve({
        success: true as const,
        choice: reads[Math.min(asked, reads.length) - 1],
      });
    };
    const target = new FakeTarget([page(URL, [el('e1')])]);
    const result = await runTask({ target, decider, saveShot, sleep: noSleep }, WANTED);
    return { result, decider };
  };

  it('is asked again when it leaves blank what the page shows, and is not done when it does so twice', async () => {
    expect((await decide(1, BLANK, { price: 42 })).result).toMatchObject({
      status: 'done',
      data: { price: 42 },
    });
    const { result } = await decide(1, BLANK);
    expect(result).toMatchObject({ status: 'low_confidence', reason: 'done_not_confirmed' });
    expect(result.data).toBeUndefined();
  });

  it('ends with a field that is rightly empty, and asks nothing more when none is', async () => {
    expect((await decide(0, BLANK)).result).toMatchObject({ status: 'done', data: BLANK });
    const { result, decider } = await decide(1, { price: 42 });
    expect(result.status).toBe('done');
    expect(decider.held).toEqual([]);
  });
});
