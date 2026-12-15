import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { AppTarget, type AxCaller } from '../src/app/app-target.js';
import type { AxHelperRequest, AxHelperResponse } from '../src/app/ax-helper-client.js';
import { buildOffers } from '../src/engine/offers.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** A fake helper: one window with a file row that has AXShowMenu and a slider with numeric bounds. */
function helper(): AxCaller & { requests: AxHelperRequest[] } {
  const requests: AxHelperRequest[] = [];
  return {
    requests,
    call(request: AxHelperRequest): Promise<AxHelperResponse> {
      requests.push(request);
      if (request.op === 'snapshot')
        return Promise.resolve({
          ok: true,
          window: { title: 'Files', x: 0, y: 0, w: 800, h: 600 },
          text: 'Files',
          elements: [
            {
              id: 'n1',
              role: 'AXRow',
              label: 'report.pdf',
              x: 10,
              y: 10,
              w: 200,
              h: 20,
              actions: ['AXShowMenu', 'AXPress'],
            },
            {
              id: 'n2',
              role: 'AXSlider',
              label: 'Volume',
              x: 10,
              y: 40,
              w: 200,
              h: 20,
              actions: ['AXIncrement', 'AXDecrement'],
              min: 0,
              max: 100,
              now: 50,
            },
            {
              id: 'n3',
              role: 'AXButton',
              label: 'OK',
              x: 10,
              y: 70,
              w: 60,
              h: 20,
              actions: ['AXPress'],
            },
          ],
        } as unknown as AxHelperResponse);
      return Promise.resolve({ ok: true } as AxHelperResponse);
    },
  };
}

async function target(): Promise<{
  ax: ReturnType<typeof helper>;
  app: AppTarget;
  snapshot: Awaited<ReturnType<AppTarget['snapshot']>>;
}> {
  const ax = helper();
  const app = new AppTarget({ app: { pid: 7, bundleId: 'com.example.files', name: 'Files' }, ax });
  const snapshot = await app.snapshot();
  return { ax, app, snapshot };
}

describe('app target: gestures by Accessibility action', () => {
  it('offers right_click where AXShowMenu is listed and set on a slider with bounds', async () => {
    const { snapshot } = await target();
    const actions = buildOffers(snapshot, {
      values: {},
      lastTyped: null,
      canGoBack: false,
      gestures: true,
    }).map((offer) => offer.action);
    expect(actions).toEqual(expect.arrayContaining(['right_click e1', 'set e2']));
    expect(actions).not.toContain('right_click e3');
  });

  it('right_click is AXShowMenu and set is setNumber, never a pointer op', async () => {
    const { ax, app } = await target();
    await app.act({ kind: 'right_click', ref: 'e1' });
    await app.act({ kind: 'set_value', ref: 'e2', value: 30 });
    const acting = ax.requests.filter((request) => request.op !== 'snapshot');
    expect(acting).toEqual([
      expect.objectContaining({ op: 'perform', nodeId: 'n1', action: 'AXShowMenu', pid: 7 }),
      expect.objectContaining({ op: 'setNumber', nodeId: 'n2', value: 30, pid: 7 }),
    ]);
  });

  it('double-click, drag and a click at a point answer needsRealInput and send nothing', async () => {
    const { ax, app } = await target();
    const outcomes = await Promise.all([
      app.act({ kind: 'double_click', ref: 'e3' }),
      app.act({ kind: 'drag', ref: 'e1', to: { x: 100, y: 100 } } as Parameters<
        AppTarget['act']
      >[0]),
      app.act({ kind: 'click_at', x: 50, y: 50 }),
    ]);
    for (const outcome of outcomes)
      expect(outcome).toMatchObject({ ok: false, needsRealInput: true });
    expect(ax.requests.filter((request) => request.op !== 'snapshot')).toEqual([]);
  });

  it('the helper performs only its six Accessibility actions', () => {
    // Pins native/ax-helper's \`performable\` set: the one list the perform op checks before acting.
    const swift = readFileSync(
      path.join(HERE, '..', 'native', 'ax-helper', 'Sources', 'marshal-ax-helper', 'main.swift'),
      'utf8',
    );
    const line =
      swift.split('\n').find((each) => each.startsWith('let performable: Set<String> = ')) ?? '';
    const listed = JSON.parse(line.slice(line.indexOf('['))) as string[];
    expect(listed.sort()).toEqual([
      'AXConfirm',
      'AXDecrement',
      'AXIncrement',
      'AXPick',
      'AXPress',
      'AXShowMenu',
    ]);
  });
});
