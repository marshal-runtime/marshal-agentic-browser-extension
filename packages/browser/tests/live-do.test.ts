import { describe, expect, it } from 'vitest';
import { BrowserService } from '../src/capabilities.js';
import { LiveTools, type LiveTaskInput, type LiveToolHost } from '../src/live/live.js';
import { FakeDecider } from './helpers.js';

interface Started {
  readonly input: LiveTaskInput;
  finish: (result: Record<string, unknown>) => void;
}

/** A host whose tasks end only when the test (or cancelTask) ends them. */
function host(): LiveToolHost & { started: Started[]; cancelled: string[]; drawn: string[][] } {
  const started: Started[] = [];
  const cancelled: string[] = [];
  const drawn: string[][] = [];
  const results = new Map<string, Promise<Record<string, unknown>>>();
  const finishers = new Map<string, (result: Record<string, unknown>) => void>();
  return {
    started,
    cancelled,
    drawn,
    invoke: () =>
      Promise.resolve({
        ok: true,
        url: 'https://shop.test/',
        title: 'Shop',
        text: 'Shop',
        elements: [],
      }),
    markText: () => Promise.resolve({ found: false }),
    pointAt: (_id, marks) => {
      const texts = marks.map(({ text }) => text);
      drawn.push(texts);
      const missing = texts.filter((text) => text === 'Nowhere');
      return Promise.resolve({
        shown: texts.filter((text) => text !== 'Nowhere'),
        missing,
        ...(missing.length ? { names: ['Checkout'] } : {}),
      });
    },
    startTask: (input) => {
      const taskId = `t${String(started.length + 1)}`;
      results.set(
        taskId,
        new Promise((resolve) => {
          finishers.set(taskId, resolve);
        }),
      );
      started.push({ input, finish: (result) => finishers.get(taskId)?.(result) });
      return Promise.resolve({ taskId });
    },
    taskResult: (taskId) => results.get(taskId) as Promise<Record<string, unknown>>,
    cancelTask: (taskId) => {
      cancelled.push(taskId);
      finishers.get(taskId)?.({ status: 'cancelled', reason: 'cancelled_by_caller', trace: [] });
      return Promise.resolve();
    },
    scriptsFor: () => [],
  };
}

const names = (spec: Record<string, unknown>): string[] =>
  (spec['tools'] as { name: string }[]).map((tool) => tool.name);

describe('Live tools: the list', () => {
  const tools = new LiveTools(host(), '/dev/null');

  it('declares do, run, look and stop by default, and no element refs anywhere', () => {
    const spec = tools.spec('browser');
    expect(spec['mode']).toBe('do');
    expect(names(spec)).toEqual(expect.arrayContaining(['do', 'run', 'look', 'stop']));
    expect(JSON.stringify(spec['tools'])).not.toMatch(/"ref"/);
    expect(String(spec['instructions'])).not.toMatch(/\be\d+\b/);
  });

  it('takes values as a list of {name, text}', () => {
    const doTool = (
      tools.spec('browser')['tools'] as {
        name: string;
        parameters: { properties: Record<string, { type: string; items?: unknown }> };
      }[]
    ).find((tool) => tool.name === 'do');
    expect(doTool?.parameters.properties['values']?.type).toBe('ARRAY');
  });

  it('gives the single-step tools with refs only to a caller that asks, without pointer unless it is offered', () => {
    expect(names(tools.spec('browser', { steps: true }))).not.toContain('pointer');
    expect(names(tools.spec('browser', { steps: true, pointer: true }))).toContain('pointer');
  });
});

describe('Live tools: do and stop', () => {
  it('passes the values list on as named values', async () => {
    const fake = host();
    const tools = new LiveTools(fake, '/dev/null');
    const answer = tools.run('s1', 'browser', 'do', {
      goal: 'fill the name',
      values: [{ name: 'name', text: 'Eval Tester' }],
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fake.started[0]?.input.values).toEqual({ name: 'Eval Tester' });
    fake.started[0]?.finish({ status: 'done', trace: [] });
    expect(await answer).toMatchObject({ ok: true, done: true, status: 'done', taskId: 't1' });
  });

  it('stop cancels the running do of that session at once', async () => {
    const fake = host();
    const tools = new LiveTools(fake, '/dev/null');
    const running = tools.run('s1', 'browser', 'do', { goal: 'fill the name', values: [] });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const stopped = await tools.run('s1', 'browser', 'stop', {});
    expect(stopped).toMatchObject({ ok: true });
    expect(fake.cancelled).toEqual(['t1']);
    expect(await running).toMatchObject({ status: 'cancelled' });
  });
});

describe('Live tools: point_at', () => {
  const marks = [{ text: 'Checkout', label: 'Press this' }];

  it('is offered in both modes and draws what it was given', async () => {
    const fake = host();
    const tools = new LiveTools(fake, '/dev/null');
    expect(names(tools.spec('browser'))).toContain('point_at');
    expect(names(tools.spec('browser', { steps: true }))).toContain('point_at');
    expect(names(tools.spec('app'))).not.toContain('point_at');
    expect(await tools.run('s1', 'browser', 'point_at', { marks })).toMatchObject({
      ok: true,
      shown: ['Checkout'],
    });
  });

  it('answers words that are not on the page with the names that are', async () => {
    const tools = new LiveTools(host(), '/dev/null');
    const answer = await tools.run('s1', 'browser', 'point_at', {
      marks: [...marks, { text: 'Nowhere', label: 'Here' }],
    });
    expect(answer).toMatchObject({
      ok: false,
      shown: ['Checkout'],
      missing: ['Nowhere'],
      names: ['Checkout'],
    });
  });

  it('clears the drawing once when work starts, and only when there is one', async () => {
    const fake = host();
    const tools = new LiveTools(fake, '/dev/null');
    await tools.run('s1', 'browser', 'point_at', { marks });
    for (const at of [0, 1]) {
      const running = tools.run('s1', 'browser', 'do', { goal: 'check out', values: [] });
      await new Promise((resolve) => setTimeout(resolve, 0));
      fake.started[at]?.finish({ status: 'done', trace: [] });
      await running;
    }
    expect(fake.drawn).toEqual([['Checkout'], []]);
  });
});

describe('pointerOffer', () => {
  it('is off by default: no pointer tool, on only when the configuration says so', async () => {
    const off = new BrowserService(() => new FakeDecider([]), {});
    const on = new BrowserService(() => new FakeDecider([]), { pointerOffer: true });
    try {
      const toolsOf = async (service: BrowserService): Promise<string[]> =>
        names(
          (await service.invoke('browser.live.tools', { kind: 'browser', steps: true }))
            .output as Record<string, unknown>,
        );
      expect(await toolsOf(off)).not.toContain('pointer');
      expect(await toolsOf(on)).toContain('pointer');
    } finally {
      await off.dispose();
      await on.dispose();
    }
  });
});
