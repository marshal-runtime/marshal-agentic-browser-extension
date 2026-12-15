/**
 * Mouse gestures in the person's own Chrome (user backend): the carried extension's chrome.debugger verbs
 * (chrome-extension/gestures.js) behind UserTab. Offered only when the extension listed them in its hello at connect;
 * an older extension answers unsupported_on_backend without a call. Secret fields stay refused for every ref verb, a held
 * drag blocks everything but drag_move and is cancelled on release/close, and grid and pointer-ring screenshots are drawn
 * on the image, never on the person's page.
 */
import jpeg from 'jpeg-js';
import { describe, expect, it } from 'vitest';
import type { TargetAction } from '../src/target.js';
import {
  BRIDGE_GESTURE_VERBS,
  BridgeError,
  type BridgeClient,
  type BridgeElement,
  type BridgeSnapshot,
  type BridgeStatus,
} from '../src/user/bridge.js';
import { crop, decodePng, drawGrid, encodePng, resize, type Rgba } from '../src/user/image.js';
import { createLocalBridgeClient, type LocalBridge } from '../src/user/local-bridge.js';
import { runTask } from '../src/engine/task.js';
import { UserTab } from '../src/user/tab.js';
import { FakeDecider, saveShot } from './helpers.js';

const URL = 'https://shop.example.com/board';
const hello = (capabilities?: readonly string[]): BridgeStatus => ({
  listening: true,
  url: 'ws://127.0.0.1:17373/bridge',
  connected: true,
  browser: {
    origin: 'chrome-extension://x',
    hello: {
      extensionVersion: capabilities ? '0.5.2' : '0.5.1',
      ...(capabilities ? { capabilities } : {}),
    },
  },
});
const ALL = ['tabs.open', 'snapshot', 'click', ...BRIDGE_GESTURE_VERBS];

function solid(width: number, height: number, value = 255): Rgba {
  return { width, height, data: new Uint8Array(width * height * 4).fill(value) };
}
/** 200x100 PNG of a 100x50 CSS-pixel viewport (device pixel ratio 2). */
const PNG = encodePng(solid(200, 100));

function item(ref: string, extra: Partial<BridgeElement> = {}): BridgeElement {
  return {
    ref,
    role: 'button',
    name: `Item ${ref}`,
    tag: 'div',
    inViewport: true,
    x: 10,
    y: 10,
    w: 20,
    h: 10,
    ...extra,
  };
}
function snap(elements: BridgeElement[], extra: Partial<BridgeSnapshot> = {}): BridgeSnapshot {
  return {
    tabId: 7,
    url: URL,
    title: 'Board',
    viewport: { width: 100, height: 50 },
    scroll: { x: 0, y: 0, height: 50 },
    text: 'Board',
    elements,
    ...extra,
  };
}
const ELEMENTS = [
  item('e4', { gestures: ['drag', 'hover', 'bogus'] }),
  item('e9', { x: 60 }),
  item('e12', {
    role: 'slider',
    tag: 'input',
    type: 'range',
    range: { min: 0, max: 100, step: 1, now: 80 },
  }),
  item('e13', { tag: 'input', type: 'password', role: 'textbox' }),
];

type Handler = (input: Record<string, unknown>) => unknown;
class FakeBridge implements BridgeClient {
  readonly calls: { name: string; input: Record<string, unknown> }[] = [];
  handlers: Record<string, Handler>;
  constructor(capabilities?: readonly string[], handlers: Record<string, Handler> = {}) {
    this.handlers = {
      'browserbridge.status': () => hello(capabilities),
      'browserbridge.tabs.open': () => ({ tabId: 7, url: URL }),
      'browserbridge.tabs.close': () => ({ closed: true }),
      'browserbridge.tabs.list': () => ({ tabs: [{ tabId: 7, url: URL, loading: false }] }),
      'browserbridge.snapshot': () => snap(ELEMENTS, capabilities ? { gestures: true } : {}),
      'browserbridge.screenshot': () => ({
        tabId: 7,
        width: 100,
        height: 50,
        path: '/tmp/never-read.png',
      }),
      'browserbridge.click': () => ({ clicked: true, url: URL, loading: false }),
      'browserbridge.hover': () => ({ ok: true, x: 20, y: 15 }),
      'browserbridge.dblclick': () => ({ ok: true, x: 20, y: 15, url: URL, loading: false }),
      'browserbridge.contextmenu': () => ({ ok: true, x: 20, y: 15 }),
      'browserbridge.clickAt': () => ({ ok: true, url: URL, loading: false }),
      'browserbridge.drag': (input) =>
        input['hold']
          ? { ok: true, held: { x: 70, y: 15 } }
          : { ok: true, url: URL, loading: false },
      'browserbridge.dragMove': (input) =>
        input['release']
          ? { ok: true, url: URL, loading: false }
          : { ok: true, held: { x: input['x'], y: input['y'] } },
      'browserbridge.dragCancel': () => ({ ok: true, released: true }),
      'browserbridge.setValue': () => ({ ok: true, now: 30 }),
      ...handlers,
    };
  }
  call<T>(name: string, input: Record<string, unknown>): Promise<T> {
    this.calls.push({ name, input });
    const handler = this.handlers[name];
    if (!handler) return Promise.reject(new BridgeError('unsupported', `${name} is not offered`));
    try {
      return Promise.resolve(handler(input) as T);
    } catch (error) {
      return Promise.reject(error as Error);
    }
  }
  named(name: string): Record<string, unknown>[] {
    return this.calls.filter((call) => call.name === name).map((call) => call.input);
  }
  gestureCalls(): string[] {
    return this.calls
      .map((call) => call.name.replace('browserbridge.', ''))
      .filter((verb) => (BRIDGE_GESTURE_VERBS as readonly string[]).includes(verb));
  }
}

async function open(bridge: FakeBridge): Promise<UserTab> {
  const tab = await UserTab.open(bridge, URL, {
    readFile: () => Promise.resolve(PNG),
    removeFile: () => Promise.resolve(),
    sleep: () => Promise.resolve(),
  });
  await tab.snapshot();
  return tab;
}

const GESTURE_ACTIONS: TargetAction[] = [
  { kind: 'hover', ref: 'e1' },
  { kind: 'double_click', ref: 'e1' },
  { kind: 'right_click', ref: 'e1' },
  { kind: 'click_at', x: 30, y: 20 },
  { kind: 'drag', ref: 'e1', to: { ref: 'e2' } },
  { kind: 'drag_move', x: 40, y: 20, release: true },
  { kind: 'set_value', ref: 'e3', value: 30 },
];

describe('gestures are decided from the hello at connect', () => {
  it('an extension without the verbs in its hello: no gestures, unsupported_on_backend, no gesture call', async () => {
    const bridge = new FakeBridge();
    const tab = await open(bridge);
    expect(tab.gestures).toBe(false);
    expect(bridge.named('browserbridge.snapshot')[0]).not.toHaveProperty('gestures');
    for (const action of GESTURE_ACTIONS) {
      const outcome = await tab.act(action);
      expect(outcome, action.kind).toMatchObject({ ok: false, unsupported: true });
      expect(outcome.error).toContain('unsupported_on_backend');
    }
    expect(bridge.gestureCalls()).toEqual([]);
  });

  it('a hello missing one verb is an older build too', async () => {
    const bridge = new FakeBridge(ALL.filter((verb) => verb !== 'setValue'));
    expect((await open(bridge)).gestures).toBe(false);
  });

  it('a status that fails at open means no gestures, never a thrown open', async () => {
    const bridge = new FakeBridge(ALL, {
      'browserbridge.status': () => {
        throw new BridgeError('failed', 'status broke');
      },
    });
    const tab = await open(bridge);
    expect(tab.gestures).toBe(false);
    expect(await tab.act({ kind: 'hover', ref: 'e1' })).toMatchObject({ unsupported: true });
  });

  it('with every verb listed: the snapshot asks for gestures and maps gestures and range', async () => {
    const bridge = new FakeBridge(ALL);
    const tab = await open(bridge);
    expect(tab.gestures).toBe(true);
    expect(bridge.named('browserbridge.snapshot')[0]).toMatchObject({ gestures: true });
    const last = await tab.snapshot();
    expect(last.elements[0]?.gestures).toEqual(['drag', 'hover']);
    expect(last.elements[2]?.range).toEqual({ min: 0, max: 100, step: 1, now: 80 });
    expect(last.elements[1]?.gestures).toBeUndefined();
  });

  it('a verb the extension refuses as unsupported mid-session is an outcome, never a throw', async () => {
    const bridge = new FakeBridge(ALL, {
      'browserbridge.hover': () => {
        throw new BridgeError('unsupported', 'gone');
      },
    });
    const tab = await open(bridge);
    expect(await tab.act({ kind: 'hover', ref: 'e1' })).toMatchObject({
      ok: false,
      unsupported: true,
    });
  });
});

describe('one bridge verb per gesture, with the bridge ref', () => {
  it('hover, double click, right click, click at a point, drag to a ref and to a point, set_value', async () => {
    const bridge = new FakeBridge(ALL);
    const tab = await open(bridge);
    expect(await tab.act({ kind: 'hover', ref: 'e1' })).toEqual({ ok: true });
    expect(tab.pointer).toMatchObject({ x: 20, y: 15 });
    expect(await tab.act({ kind: 'double_click', ref: 'e1' })).toMatchObject({
      ok: true,
      navigated: false,
    });
    expect(await tab.act({ kind: 'right_click', ref: 'e2' })).toEqual({ ok: true });
    expect(await tab.act({ kind: 'click_at', x: 30, y: 20 })).toMatchObject({ ok: true });
    expect(tab.pointer).toMatchObject({ x: 30, y: 20 });
    expect(await tab.act({ kind: 'drag', ref: 'e1', to: { ref: 'e2' } })).toMatchObject({
      ok: true,
    });
    expect(await tab.act({ kind: 'drag', ref: 'e1', to: { x: 90, y: 40 } })).toMatchObject({
      ok: true,
    });
    expect(await tab.act({ kind: 'set_value', ref: 'e3', value: 30 })).toEqual({ ok: true });
    expect(bridge.named('browserbridge.hover')).toEqual([{ tabId: 7, ref: 'e4' }]);
    expect(bridge.named('browserbridge.dblclick')).toEqual([{ tabId: 7, ref: 'e4' }]);
    expect(bridge.named('browserbridge.contextmenu')).toEqual([{ tabId: 7, ref: 'e9' }]);
    expect(bridge.named('browserbridge.clickAt')).toEqual([{ tabId: 7, x: 30, y: 20 }]);
    expect(bridge.named('browserbridge.drag')).toEqual([
      { tabId: 7, ref: 'e4', to: { ref: 'e9' } },
      { tabId: 7, ref: 'e4', to: { x: 90, y: 40 } },
    ]);
    expect(bridge.named('browserbridge.setValue')).toEqual([{ tabId: 7, ref: 'e12', value: 30 }]);
  });

  it('a double click that navigates waits for the load and says so', async () => {
    let listed = 0;
    const bridge = new FakeBridge(ALL, {
      'browserbridge.dblclick': () => ({ ok: true, x: 1, y: 1, url: URL, loading: true }),
      'browserbridge.tabs.list': () => {
        listed += 1;
        return { tabs: [{ tabId: 7, url: `${URL}/item`, loading: listed < 2 }] };
      },
    });
    const tab = await open(bridge);
    expect(await tab.act({ kind: 'double_click', ref: 'e1' })).toEqual({
      ok: true,
      navigated: true,
    });
  });

  it('an unknown ref (the element or the drop target) is refused before any call', async () => {
    const bridge = new FakeBridge(ALL);
    const tab = await open(bridge);
    expect((await tab.act({ kind: 'hover', ref: 'e99' })).error).toContain('unknown-ref');
    expect((await tab.act({ kind: 'drag', ref: 'e1', to: { ref: 'e99' } })).error).toContain(
      'unknown-ref',
    );
    expect(bridge.gestureCalls()).toEqual([]);
  });
});

describe('a secret field is refused for every ref verb', () => {
  it('hover, double/right click, drag from or onto it and set_value never reach the bridge', async () => {
    const bridge = new FakeBridge(ALL);
    const tab = await open(bridge);
    const refused: TargetAction[] = [
      { kind: 'hover', ref: 'e4' },
      { kind: 'double_click', ref: 'e4' },
      { kind: 'right_click', ref: 'e4' },
      { kind: 'drag', ref: 'e4', to: { x: 10, y: 10 } },
      { kind: 'drag', ref: 'e1', to: { ref: 'e4' } },
      { kind: 'set_value', ref: 'e4', value: 1 },
    ];
    for (const action of refused) {
      const outcome = await tab.act(action);
      expect(outcome.ok, action.kind).toBe(false);
      expect(outcome.error).toContain('secret-field');
    }
    expect(bridge.gestureCalls()).toEqual([]);
  });
});

describe('a held drag', () => {
  it('blocks everything but drag_move, moves, and drops on release', async () => {
    const bridge = new FakeBridge(ALL);
    const tab = await open(bridge);
    expect(await tab.act({ kind: 'drag', ref: 'e1', to: { ref: 'e2' }, hold: true })).toEqual({
      ok: true,
    });
    expect(bridge.named('browserbridge.drag')[0]).toMatchObject({ hold: true });
    expect(tab.pointer).toMatchObject({ x: 70, y: 15 });
    for (const action of [
      { kind: 'click', ref: 'e2' },
      { kind: 'hover', ref: 'e2' },
      { kind: 'scroll', direction: 'down' },
    ] as TargetAction[])
      expect((await tab.act(action)).error, action.kind).toContain('drag-held');
    expect(await tab.act({ kind: 'drag_move', x: 80, y: 30 })).toEqual({ ok: true });
    expect(tab.pointer).toMatchObject({ x: 80, y: 30 });
    expect(await tab.act({ kind: 'drag_move', x: 85, y: 30, release: true })).toMatchObject({
      ok: true,
    });
    expect(bridge.named('browserbridge.dragMove')).toEqual([
      { tabId: 7, x: 80, y: 30, release: false },
      { tabId: 7, x: 85, y: 30, release: true },
    ]);
    // Released: other actions run again, and release() has nothing to cancel.
    expect(await tab.act({ kind: 'click', ref: 'e2' })).toMatchObject({ ok: true });
    await tab.release();
    expect(bridge.named('browserbridge.dragCancel')).toEqual([]);
  });

  it('drag_move with nothing held is refused without a call', async () => {
    const bridge = new FakeBridge(ALL);
    const tab = await open(bridge);
    expect((await tab.act({ kind: 'drag_move', x: 1, y: 1 })).error).toContain('no-drag');
    expect(bridge.named('browserbridge.dragMove')).toEqual([]);
  });

  it('release() cancels it in the page; close() cancels before closing the tab', async () => {
    const bridge = new FakeBridge(ALL);
    const tab = await open(bridge);
    await tab.act({ kind: 'drag', ref: 'e1', to: { x: 50, y: 20 }, hold: true });
    await tab.release();
    expect(bridge.named('browserbridge.dragCancel')).toEqual([{ tabId: 7 }]);
    expect(await tab.act({ kind: 'click', ref: 'e2' })).toMatchObject({ ok: true });
    await tab.act({ kind: 'drag', ref: 'e1', to: { x: 50, y: 20 }, hold: true });
    await tab.close();
    const names = bridge.calls.map((call) => call.name);
    expect(names.slice(-2)).toEqual(['browserbridge.dragCancel', 'browserbridge.tabs.close']);
  });

  it('when the extension already let go (no-drag), the tab stops holding too', async () => {
    const bridge = new FakeBridge(ALL, {
      'browserbridge.dragMove': () => {
        throw new BridgeError('failed', 'No drag holds the mouse button.', 'no-drag');
      },
    });
    const tab = await open(bridge);
    await tab.act({ kind: 'drag', ref: 'e1', to: { x: 50, y: 20 }, hold: true });
    expect((await tab.act({ kind: 'drag_move', x: 60, y: 20 })).ok).toBe(false);
    expect(await tab.act({ kind: 'click', ref: 'e2' })).toMatchObject({ ok: true });
  });
});

describe('grid and pointer-ring screenshots are drawn on the image', () => {
  it('a grid over a region: that region only, longer side 768, JPEG, lines and cell names drawn', async () => {
    const bridge = new FakeBridge(ALL);
    const tab = await open(bridge);
    const shot = await tab.screenshot({ grid: { x: 0, y: 0, w: 100, h: 50, cols: 4, rows: 2 } });
    expect(shot.mimeType).toBe('image/jpeg');
    const image = jpeg.decode(Buffer.from(shot.data, 'base64'), { useTArray: true });
    expect([image.width, image.height]).toEqual([768, 384]);
    const at = (x: number, y: number): number => image.data[(y * image.width + x) * 4] ?? 0;
    // The page is white; a grid line (dark) at the column border, the cell name tag near A2's corner.
    expect(at(192, 200)).toBeLessThan(120);
    expect(at(100, 200)).toBeGreaterThan(200);
    // A smaller width is honoured as the longer side.
    const small = await tab.screenshot({
      grid: { x: 10, y: 10, w: 40, h: 20, cols: 2, rows: 2 },
      width: 400,
    });
    const decoded = jpeg.decode(Buffer.from(small.data, 'base64'), { useTArray: true });
    expect([decoded.width, decoded.height]).toEqual([400, 200]);
  });

  it('the held pointer is a red ring on the image, at the CSS point times the pixel ratio', async () => {
    const bridge = new FakeBridge(ALL);
    const tab = await open(bridge);
    const shot = await tab.screenshot({ pointer: { x: 50, y: 25 } });
    const image = decodePng(Buffer.from(shot.data, 'base64'));
    const pixel = (x: number, y: number): number[] => [
      ...image.data.subarray((y * image.width + x) * 4, (y * image.width + x) * 4 + 3),
    ];
    // Ratio 2: the ring runs 22..28 px from (100, 50); its centre stays clear.
    expect(pixel(100 - 25, 50)).toEqual([0xee, 0, 0]);
    expect(pixel(100, 50)).toEqual([255, 255, 255]);
    // An extension without gestures: no ring promised, the plain picture comes back.
    const old = await open(new FakeBridge());
    const plain = await old.screenshot({ pointer: { x: 50, y: 25 } });
    expect(Buffer.from(plain.data, 'base64').equals(PNG)).toBe(true);
  });

  it('crop pads outside the image with white and resize scales both ways', () => {
    const image = solid(10, 10, 0);
    const cut = crop(image, 5, 5, 10, 10);
    expect([cut.width, cut.height]).toEqual([10, 10]);
    expect([...cut.data.subarray(0, 4)]).toEqual([0, 0, 0, 0]);
    expect(cut.data[(9 * 10 + 9) * 4]).toBe(255);
    expect([resize(image, 20, 5).width, resize(image, 20, 5).height]).toEqual([20, 5]);
    expect([resize(image, 4, 4).width, resize(image, 4, 4).height]).toEqual([4, 4]);
    const white = solid(100, 50);
    drawGrid(white, 2, 1);
    expect(white.data[(25 * 100 + 50) * 4]).toBe(40);
  });
});

describe('the carried bridge sends a gesture verb only to an extension that listed it', () => {
  function stubBridge(capabilities?: readonly string[]): {
    requests: { method: string; params: Record<string, unknown>; timeoutMs?: number }[];
    client: BridgeClient;
  } {
    const requests: { method: string; params: Record<string, unknown>; timeoutMs?: number }[] = [];
    const bridge = {
      ensureListening: () => Promise.resolve(),
      waitForBrowser: () => Promise.resolve(true),
      status: () => ({ ...hello(capabilities), port: 17373 }),
      request: (method: string, params: Record<string, unknown>, timeoutMs?: number) => {
        requests.push({ method, params, ...(timeoutMs ? { timeoutMs } : {}) });
        return Promise.resolve({ ok: true });
      },
    };
    return { requests, client: createLocalBridgeClient(bridge as unknown as LocalBridge, '/tmp') };
  }

  it('an older hello: unsupported BridgeError, nothing sent; plain verbs still go', async () => {
    const { requests, client } = stubBridge();
    for (const verb of BRIDGE_GESTURE_VERBS) {
      const failure = await client
        .call(`browserbridge.${verb}`, { tabId: 7 })
        .catch((error: unknown) => error);
      expect(failure, verb).toBeInstanceOf(BridgeError);
      expect((failure as BridgeError).code).toBe('unsupported');
    }
    await client.call('browserbridge.click', { tabId: 7, ref: 'e4' });
    expect(requests.map((request) => request.method)).toEqual(['click']);
  });

  it('a listed verb goes through with its own time limit', async () => {
    const { requests, client } = stubBridge(ALL);
    await client.call('browserbridge.hover', { tabId: 7, ref: 'e4' });
    await client.call('browserbridge.setValue', { tabId: 7, ref: 'e4', value: 3 });
    expect(requests).toEqual([
      { method: 'hover', params: { tabId: 7, ref: 'e4' } },
      { method: 'setValue', params: { tabId: 7, ref: 'e4', value: 3 }, timeoutMs: 60_000 },
    ]);
  });
});

describe('the task engine offers gestures on the user backend only when the extension has them', () => {
  const menu = (): BridgeSnapshot =>
    snap([item('e4', { name: 'Products', gestures: ['hover'] })], { gestures: true });

  it('a hover listener gets "hover e1", and the decision runs through browserbridge.hover', async () => {
    const bridge = new FakeBridge(ALL, { 'browserbridge.snapshot': menu });
    const tab = await open(bridge);
    const decider = new FakeDecider([{ choice: 'hover e1' }, { choice: 'done', goalMet: 0.95 }]);
    const result = await runTask(
      { target: tab, decider, saveShot, sleep: () => Promise.resolve() },
      { goal: 'open the Products menu', vision: false },
    );
    const question = decider.judged[0]?.questions['next_action'] as {
      criteria: Record<string, string>;
    };
    expect(Object.keys(question.criteria)).toContain('hover e1');
    expect(bridge.named('browserbridge.hover')).toEqual([{ tabId: 7, ref: 'e4' }]);
    expect(result.status).toBe('done');
  });

  it('an older extension: the same page gets no gesture offer', async () => {
    const bridge = new FakeBridge(undefined, { 'browserbridge.snapshot': menu });
    const tab = await open(bridge);
    const decider = new FakeDecider([{ choice: 'done', goalMet: 0.95 }]);
    await runTask(
      { target: tab, decider, saveShot, sleep: () => Promise.resolve() },
      { goal: 'open the Products menu', vision: false },
    );
    const question = decider.judged[0]?.questions['next_action'] as {
      criteria: Record<string, string>;
    };
    expect(Object.keys(question.criteria)).not.toContain('hover e1');
    expect(bridge.gestureCalls()).toEqual([]);
  });
});
