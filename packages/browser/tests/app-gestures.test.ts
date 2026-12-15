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

describe('app target: menu commands without real input', () => {
  /** An app with no window open: the helper answers its menu commands, zero-sized (their menus are closed). */
  function noWindow(
    reopenedWindow: unknown = null,
    copies = 1,
  ): AxCaller & { requests: AxHelperRequest[] } {
    const requests: AxHelperRequest[] = [];
    return {
      requests,
      call(request: AxHelperRequest): Promise<AxHelperResponse> {
        requests.push(request);
        if (request.op === 'snapshot')
          return Promise.resolve({
            ok: true,
            window: null,
            copies,
            text: 'No window is open for TextEdit',
            elements: [
              {
                id: 'm1',
                role: 'AXMenuItem',
                label: 'File > New',
                x: 0,
                y: 0,
                w: 0,
                h: 0,
                where: 'menu bar',
                actions: ['AXPress'],
              },
              {
                id: 'm2',
                role: 'AXMenuItem',
                label: 'File > Open…',
                x: 0,
                y: 0,
                w: 0,
                h: 0,
                where: 'menu bar',
                actions: ['AXPress'],
              },
            ],
          } as unknown as AxHelperResponse);
        if (request.op === 'screenshot')
          return Promise.resolve({
            ok: true,
            data: 'AAAA',
            mimeType: 'image/png',
          } as AxHelperResponse);
        if (request.op === 'reopen')
          return Promise.resolve({
            ok: true,
            window: reopenedWindow,
          } as unknown as AxHelperResponse);
        return Promise.resolve({ ok: true } as AxHelperResponse);
      },
    };
  }

  it('offers opening a window the way the Dock icon does, after the menu commands, and asks the helper to reopen', async () => {
    const ax = noWindow({ title: 'Untitled', x: 100, y: 100, w: 600, h: 400 });
    const app = new AppTarget({
      app: { pid: 9, bundleId: 'com.apple.TextEdit', name: 'TextEdit' },
      ax,
    });
    const snapshot = await app.snapshot();
    expect(snapshot.elements.map((element) => element.ref)).toEqual(['e1', 'e2', 'e3']);
    expect(snapshot.elements[2]).toMatchObject({ kind: 'click', node: 'reopen:' });
    const offers = buildOffers(snapshot, {
      values: {},
      lastTyped: null,
      canGoBack: false,
      gestures: true,
    });
    expect(offers.some((offer) => offer.action === 'click e3')).toBe(true);
    expect(await app.act({ kind: 'click', ref: 'e3' })).toEqual({ ok: true });
    expect(ax.requests.at(-1)).toMatchObject({ op: 'reopen', pid: 9 });
    expect(ax.requests.at(-1)).not.toHaveProperty('allowForeground');
  });

  it('marks a state with no window as ready, so the engine does not ask whether it has loaded', async () => {
    const app = new AppTarget({
      app: { pid: 9, bundleId: 'com.apple.TextEdit', name: 'TextEdit' },
      ax: noWindow(),
    });
    expect((await app.snapshot()).ready).toBe(true);
  });

  it('does not offer the reopen when two copies of the app run, and says why', async () => {
    const app = new AppTarget({
      app: { pid: 9, bundleId: 'com.apple.TextEdit', name: 'TextEdit' },
      ax: noWindow(null, 2),
    });
    const snapshot = await app.snapshot();
    expect(snapshot.elements.map((element) => element.node)).toEqual(['m1', 'm2']);
    expect(snapshot.text).toContain('2 copies');
  });

  it('says so when the reopen opened no window', async () => {
    const ax = noWindow(null);
    const app = new AppTarget({
      app: { pid: 9, bundleId: 'com.apple.TextEdit', name: 'TextEdit' },
      ax,
    });
    await app.snapshot();
    const outcome = await app.act({ kind: 'click', ref: 'e3' });
    expect(outcome.ok).toBe(false);
  });

  it("asks for the menus' commands, not open menus, and offers File > New as a click that is an AXPress", async () => {
    const ax = noWindow();
    const app = new AppTarget({
      app: { pid: 9, bundleId: 'com.apple.TextEdit', name: 'TextEdit' },
      ax,
    });
    const snapshot = await app.snapshot();
    expect(ax.requests[0]).toMatchObject({
      op: 'snapshot',
      menus: false,
      menuCommands: true,
      pid: 9,
    });
    const offers = buildOffers(snapshot, {
      values: {},
      lastTyped: null,
      canGoBack: false,
      gestures: true,
    });
    const fileNew = offers.find((offer) => offer.element?.label === 'File > New');
    expect(fileNew).toMatchObject({ action: 'click e1', kind: 'click' });
    expect(fileNew?.description).toBe('click menu item "File > New", menu bar');
    await app.act({ kind: 'click', ref: 'e1' });
    expect(ax.requests.at(-1)).toMatchObject({ op: 'press', nodeId: 'm1', pid: 9 });
  });

  it("with real input allowed it reads the menu bar as before, and a closed menu's command is never marked on a screenshot", async () => {
    const ax = noWindow();
    const app = new AppTarget({
      app: { pid: 9, bundleId: 'com.apple.TextEdit', name: 'TextEdit' },
      ax,
      allowRealInput: true,
    });
    const snapshot = await app.snapshot();
    expect(ax.requests[0]).toMatchObject({ op: 'snapshot', menus: true, menuCommands: false });
    await app.screenshot({ marks: snapshot.elements });
    expect(ax.requests.at(-1)).toMatchObject({ op: 'screenshot', marks: [] });
  });
});
