/**
 * Mouse gestures in the person's-Chrome backend, end to end: a throwaway headless Chrome for Testing with the Marley
 * extension loaded, the carried bridge on a free port, and UserTab driving the fixture pages (tests/fixtures/gestures,
 * the same pages the Dexter gesture bench uses). Each page reports its own pass or fail (POST /report); the seconds per
 * step are printed and, with MB_PROOF_DIR, written to user-gestures.jsonl with the grid and held-pointer pictures.
 *
 *   - MB_GESTURE_EXTENSION_DIR: an extension build with the gesture verbs (a marley-browser-extension chrome-extension
 *     folder). Without it the carried build (dist/chrome-extension, vendored from main) is used when it has gestures.js.
 *   - dist/chrome-extension (the carried build): when its hello lists no gesture verbs, the "older extension" block
 *     checks that every gesture is unsupported_on_backend with nothing sent.
 *
 * Nothing here touches the person's own Chrome or profile. Skipped without Chrome for Testing (MB_CHROME_FOR_TESTING).
 */
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  appendFileSync,
} from 'node:fs';
import http from 'node:http';
import { createServer, type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SnapshotElement, TargetAction } from '../src/target.js';
import { BRIDGE_GESTURE_VERBS, type BridgeClient } from '../src/user/bridge.js';
import { createLocalBridgeClient, LocalBridge } from '../src/user/local-bridge.js';
import { carriedExtension } from '../src/user/status.js';
import { UserTab } from '../src/user/tab.js';
import { chromeForTesting, launchThrowawayChrome } from '../scripts/carried-chrome.mjs';

type ThrowawayChrome = Awaited<ReturnType<typeof launchThrowawayChrome>>;

const CHROME = chromeForTesting();
const CARRIED = fileURLToPath(new URL('../dist/chrome-extension', import.meta.url));
const FIXTURES = fileURLToPath(new URL('./fixtures/gestures', import.meta.url));
const GESTURE_BUILD =
  process.env['MB_GESTURE_EXTENSION_DIR'] ??
  (existsSync(path.join(CARRIED, 'gestures.js')) ? CARRIED : undefined);
const PROOF_DIR = process.env['MB_PROOF_DIR'];
const RUN = `g${String(Date.now())}`;
const hasChrome = Boolean(CHROME);
if (!hasChrome)
  console.warn('[user-gestures.real] SKIPPED: needs Chrome for Testing (MB_CHROME_FOR_TESTING)');
if (hasChrome && !GESTURE_BUILD)
  console.warn(
    '[user-gestures.real] gesture block SKIPPED: set MB_GESTURE_EXTENSION_DIR to a build with the verbs',
  );

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

interface Report {
  readonly run: string;
  readonly task: string;
  readonly ok: boolean;
  readonly detail: string;
}

/** The fixture pages and what they report. */
async function fixtureServer(): Promise<{ server: http.Server; base: string; reports: Report[] }> {
  const reports: Report[] = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    if (req.method === 'POST' && url.pathname === '/report') {
      let body = '';
      req.on('data', (chunk: Buffer) => (body += chunk.toString('utf8')));
      req.on('end', () => {
        try {
          reports.push(JSON.parse(body) as Report);
        } catch {
          // not a report
        }
        res.writeHead(204).end();
      });
      return;
    }
    const file = path.join(FIXTURES, path.basename(url.pathname));
    if (!url.pathname.endsWith('.html') || !existsSync(file)) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(readFileSync(file));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    server,
    base: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
    reports,
  };
}

interface Rig {
  readonly chrome: ThrowawayChrome;
  readonly localBridge: LocalBridge;
  readonly bridge: BridgeClient;
  readonly scratch: string;
}

async function rig(folder: string): Promise<Rig> {
  const scratch = mkdtempSync(path.join(os.tmpdir(), 'mb-user-gestures-'));
  // Pinned to the folder's own extension id (the gesture build keeps the carried manifest's key, so the same id).
  const localBridge = new LocalBridge(await freePort(), {
    extensionId: String(carriedExtension([folder]).extensionId),
  });
  await localBridge.start();
  const bridge = createLocalBridgeClient(localBridge, path.join(scratch, 'shots'));
  // A cold start on the Linux dev machine is sometimes too slow: the extension's worker came up after the address was
  // stored and never said hello, or the popup did not store it in time (9 of about 35 launches on one day). A fresh Chrome then connects.
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    // The bench's width: at headless Chrome's default (780 px) the board's third column wraps below the fold.
    const chrome = await launchThrowawayChrome(CHROME as string, folder, {
      windowSize: '1280,900',
    });
    try {
      await chrome.setBridgeAddress(String(localBridge.status().url));
      if (await localBridge.waitForBrowser(20_000)) return { chrome, localBridge, bridge, scratch };
      console.warn(
        `[user-gestures.real] launch ${String(attempt)}: Chrome never connected to the bridge`,
      );
    } catch (error) {
      console.warn(`[user-gestures.real] launch ${String(attempt)}: ${String(error)}`);
    }
    await chrome.close();
  }
  await localBridge.stop();
  throw new Error('the throwaway Chrome never connected to the bridge');
}

async function unrig(rigged: Rig | undefined): Promise<void> {
  if (!rigged) return;
  await rigged.chrome.close();
  await rigged.localBridge.stop();
  rmSync(rigged.scratch, { recursive: true, force: true });
}

const seconds = (ms: number): number => Math.round(ms) / 1000;

/** Times one step and records it (console, and MB_PROOF_DIR/user-gestures.jsonl). */
async function step<T>(task: string, name: string, work: () => Promise<T>): Promise<T> {
  const began = performance.now();
  const value = await work();
  const took = seconds(performance.now() - began);
  const line = { run: RUN, task, step: name, seconds: took };
  console.log(`[user-gestures.real] ${task} ${name}: ${String(took)} s`);
  if (PROOF_DIR)
    appendFileSync(path.join(PROOF_DIR, 'user-gestures.jsonl'), `${JSON.stringify(line)}\n`);
  return value;
}

async function reported(reports: Report[], task: string, run: string): Promise<Report | undefined> {
  const until = Date.now() + 5_000;
  for (;;) {
    const found = reports.filter((report) => report.task === task && report.run === run).at(-1);
    if (found || Date.now() > until) return found;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

function record(task: string, run: string, report: Report | undefined, total: number): void {
  const line = {
    run,
    task,
    pass: report?.ok === true,
    detail: report?.detail ?? 'no report',
    seconds: seconds(total),
  };
  console.log(`[user-gestures.real] RESULT ${JSON.stringify(line)}`);
  if (PROOF_DIR)
    appendFileSync(path.join(PROOF_DIR, 'user-gestures.jsonl'), `${JSON.stringify(line)}\n`);
}

const byLabel = (
  elements: readonly SnapshotElement[],
  label: string,
): SnapshotElement | undefined => elements.find((element) => element.label.trim() === label);

const centre = (element: SnapshotElement): { x: number; y: number } => {
  const [x, y, w, h] = element.box ?? [0, 0, 0, 0];
  return { x: x + w / 2, y: y + h / 2 };
};

describe.skipIf(!hasChrome || !GESTURE_BUILD)(
  "user backend gestures: the extension's chrome.debugger verbs in a throwaway Chrome for Testing",
  () => {
    let rigged: Rig | undefined;
    let fixtures: Awaited<ReturnType<typeof fixtureServer>>;

    beforeAll(async () => {
      fixtures = await fixtureServer();
      rigged = await rig(GESTURE_BUILD as string);
    }, 150_000);

    afterAll(async () => {
      await unrig(rigged);
      await new Promise<void>((resolve) => fixtures.server.close(() => resolve()));
    });

    const open = async (task: string, run: string): Promise<UserTab> =>
      step(task, 'open', () =>
        UserTab.open((rigged as Rig).bridge, `${fixtures.base}/${task}.html?run=${run}`),
      );

    it('the extension lists every gesture verb in its hello, and the tab offers gestures', async () => {
      const listed = (rigged as Rig).localBridge.status().browser?.hello?.capabilities ?? [];
      expect(BRIDGE_GESTURE_VERBS.filter((verb) => !listed.includes(verb))).toEqual([]);
      const tab = await open('dnd', `${RUN}-probe`);
      expect(tab.gestures).toBe(true);
      await tab.close();
    }, 60_000);

    it('dnd: drags Candle into Done (pointer events, background tab)', async () => {
      const began = performance.now();
      const run = `${RUN}-dnd`;
      const tab = await open('dnd', run);
      const page = await step('dnd', 'snapshot', () => tab.snapshot());
      const lamp = byLabel(page.elements, 'Lamp');
      const candle = byLabel(page.elements, 'Candle');
      const rug = byLabel(page.elements, 'Rug');
      expect(candle?.gestures).toContain('drag');
      const [lx, , lw] = lamp?.box ?? [0, 0, 0, 0];
      const [rx, ry, , rh] = rug?.box ?? [0, 0, 0, 0];
      const done = { x: lx + 2 * (rx - lx) + lw / 2, y: ry + rh / 2 };
      const outcome = await step('dnd', 'drag', () =>
        tab.act({ kind: 'drag', ref: String(candle?.ref), to: done }),
      );
      expect(outcome).toMatchObject({ ok: true });
      const report = await reported(fixtures.reports, 'dnd', run);
      record('dnd', run, report, performance.now() - began);
      await tab.close();
      expect(report).toMatchObject({ ok: true });
    }, 60_000);

    it('dnd with hold: picks Candle up, looks (pointer ring), moves on and drops in Done', async () => {
      const began = performance.now();
      const run = `${RUN}-dnd-hold`;
      const tab = await open('dnd', run);
      const page = await step('dnd-hold', 'snapshot', () => tab.snapshot());
      const lamp = byLabel(page.elements, 'Lamp');
      const candle = byLabel(page.elements, 'Candle');
      const rug = byLabel(page.elements, 'Rug');
      const [lx, , lw] = lamp?.box ?? [0, 0, 0, 0];
      const [rx, ry, , rh] = rug?.box ?? [0, 0, 0, 0];
      const doing = { x: rx + lw / 2, y: ry + rh * 3 };
      const done = { x: lx + 2 * (rx - lx) + lw / 2, y: ry + rh / 2 };
      expect(
        await step('dnd-hold', 'drag hold', () =>
          tab.act({ kind: 'drag', ref: String(candle?.ref), to: doing, hold: true }),
        ),
      ).toMatchObject({ ok: true });
      // Held: the engine's look sees where the item is from the ring drawn on the picture.
      const shot = await step('dnd-hold', 'screenshot ring', () =>
        tab.screenshot({ pointer: doing, format: 'jpeg', width: 768 }),
      );
      if (PROOF_DIR)
        writeFileSync(
          path.join(PROOF_DIR, 'user-gestures-held-ring.jpg'),
          Buffer.from(shot.data, 'base64'),
        );
      expect((await tab.act({ kind: 'click', ref: String(rug?.ref) })).error).toContain(
        'drag-held',
      );
      expect(
        await step('dnd-hold', 'drag_move release', () =>
          tab.act({ kind: 'drag_move', x: done.x, y: done.y, release: true }),
        ),
      ).toMatchObject({ ok: true });
      const report = await reported(fixtures.reports, 'dnd', run);
      record('dnd-hold', run, report, performance.now() - began);
      await tab.close();
      expect(report).toMatchObject({ ok: true });
    }, 60_000);

    // An HTML drag (draggable="true", dragstart/dragover/drop): Chrome's own drag, intercepted and played as drag events.
    // The page also reports what it saw of its visibility (whileDrawing keeps the background tab drawing during the drag).
    const htmlDrag = async (task: string, hold: boolean): Promise<void> => {
      const began = performance.now();
      const run = `${RUN}-${task}`;
      const tab = await open('dnd-html', run);
      const page = await step(task, 'snapshot', () => tab.snapshot());
      const lamp = byLabel(page.elements, 'Lamp');
      const candle = byLabel(page.elements, 'Candle');
      const rug = byLabel(page.elements, 'Rug');
      expect(candle?.gestures).toContain('drag');
      const [lx, , lw] = lamp?.box ?? [0, 0, 0, 0];
      const [rx, ry, , rh] = rug?.box ?? [0, 0, 0, 0];
      const done = { x: lx + 2 * (rx - lx) + lw / 2, y: ry + rh / 2 };
      if (hold) {
        const doing = { x: rx + lw / 2, y: ry + rh * 3 };
        expect(
          await step(task, 'drag hold', () =>
            tab.act({ kind: 'drag', ref: String(candle?.ref), to: doing, hold: true }),
          ),
        ).toMatchObject({ ok: true });
        expect(
          await step(task, 'drag_move release', () =>
            tab.act({ kind: 'drag_move', x: done.x, y: done.y, release: true }),
          ),
        ).toMatchObject({ ok: true });
      } else {
        expect(
          await step(task, 'drag', () =>
            tab.act({ kind: 'drag', ref: String(candle?.ref), to: done }),
          ),
        ).toMatchObject({ ok: true });
      }
      const report = await reported(fixtures.reports, 'dnd-html', run);
      record(task, run, report, performance.now() - began);
      await tab.close();
      expect(report).toMatchObject({ ok: true });
    };

    it('dnd-html: an HTML drag (draggable, dragstart/drop) moves Candle into Done', async () => {
      await htmlDrag('dnd-html', false);
    }, 60_000);

    it('dnd-html with hold: the intercepted drag is held, moved on and dropped in Done', async () => {
      await htmlDrag('dnd-html-hold', true);
    }, 60_000);

    it('a held drag left behind is cancelled by release(): nothing dropped, the tab acts again', async () => {
      const run = `${RUN}-dnd-cancel`;
      const tab = await open('dnd', run);
      const page = await tab.snapshot();
      const candle = byLabel(page.elements, 'Candle');
      const rug = byLabel(page.elements, 'Rug');
      await tab.act({
        kind: 'drag',
        ref: String(candle?.ref),
        to: centre(rug as SnapshotElement),
        hold: true,
      });
      await step('dnd-cancel', 'release', () => tab.release());
      const pointer = await (rigged as Rig).bridge.call<{ held?: boolean }>(
        'browserbridge.pointerAt',
        {
          tabId: tab.tabId,
        },
      );
      expect(pointer.held).toBe(false);
      expect(await tab.act({ kind: 'wait', ms: 10 })).toMatchObject({ ok: true });
      await tab.close();
    }, 60_000);

    it('hover: opens the Products menu, then clicks Laptops', async () => {
      const began = performance.now();
      const run = `${RUN}-hover`;
      const tab = await open('hover', run);
      const page = await step('hover', 'snapshot', () => tab.snapshot());
      const products = page.elements.find((element) => element.label.trim().startsWith('Products'));
      expect(products?.gestures).toContain('hover');
      expect(
        await step('hover', 'hover', () => tab.act({ kind: 'hover', ref: String(products?.ref) })),
      ).toMatchObject({ ok: true });
      const menu = await step('hover', 'snapshot', () => tab.snapshot());
      const laptops = byLabel(menu.elements, 'Laptops');
      expect(laptops).toBeDefined();
      expect(
        await step('hover', 'click', () => tab.act({ kind: 'click', ref: String(laptops?.ref) })),
      ).toMatchObject({ ok: true });
      const report = await reported(fixtures.reports, 'hover', run);
      record('hover', run, report, performance.now() - began);
      await tab.close();
      expect(report).toMatchObject({ ok: true });
    }, 60_000);

    it('slider-native: set_value 30 on a range input', async () => {
      const began = performance.now();
      const run = `${RUN}-slider-native`;
      const tab = await open('slider-native', run);
      const page = await step('slider-native', 'snapshot', () => tab.snapshot());
      const slider = page.elements.find((element) => element.range !== undefined);
      expect(slider?.range).toMatchObject({ min: 0, max: 100, now: 80 });
      expect(
        await step('slider-native', 'set_value', () =>
          tab.act({ kind: 'set_value', ref: String(slider?.ref), value: 30 }),
        ),
      ).toMatchObject({ ok: true });
      const report = await reported(fixtures.reports, 'slider-native', run);
      record('slider-native', run, report, performance.now() - began);
      await tab.close();
      expect(report).toMatchObject({ ok: true });
    }, 60_000);

    it('slider-custom: drags the knob from 450 to 200 (and the pointing grid is drawn on the picture)', async () => {
      const began = performance.now();
      const run = `${RUN}-slider-custom`;
      const tab = await open('slider-custom', run);
      const page = await step('slider-custom', 'snapshot', () => tab.snapshot());
      const knob = page.elements.find((element) => element.gestures?.includes('drag'));
      expect(knob).toBeDefined();
      const from = centre(knob as SnapshotElement);
      // The bridge's own capture, apart from the grid drawn on it.
      await step('slider-custom', 'capture', () => tab.capture());
      const grid = await step('slider-custom', 'grid screenshot', () =>
        tab.screenshot({
          grid: { x: 0, y: 0, w: page.viewport.w, h: page.viewport.h, cols: 8, rows: 6 },
        }),
      );
      expect(grid.mimeType).toBe('image/jpeg');
      if (PROOF_DIR)
        writeFileSync(
          path.join(PROOF_DIR, 'user-gestures-grid.jpg'),
          Buffer.from(grid.data, 'base64'),
        );
      const action: TargetAction = {
        kind: 'drag',
        ref: String(knob?.ref),
        to: { x: from.x - 250, y: from.y },
      };
      expect(await step('slider-custom', 'drag', () => tab.act(action))).toMatchObject({
        ok: true,
      });
      const report = await reported(fixtures.reports, 'slider-custom', run);
      record('slider-custom', run, report, performance.now() - began);
      await tab.close();
      expect(report).toMatchObject({ ok: true });
    }, 60_000);
  },
);

describe.skipIf(!hasChrome || !existsSync(path.join(CARRIED, 'manifest.json')))(
  'user backend with the carried (older) extension build: gestures answer unsupported_on_backend',
  () => {
    let rigged: Rig | undefined;
    let fixtures: Awaited<ReturnType<typeof fixtureServer>>;

    beforeAll(async () => {
      fixtures = await fixtureServer();
      rigged = await rig(CARRIED);
    }, 150_000);

    afterAll(async () => {
      await unrig(rigged);
      await new Promise<void>((resolve) => fixtures.server.close(() => resolve()));
    });

    it('decided from the hello: no gestures offered, each kind unsupported, the page untouched', async () => {
      const listed = (rigged as Rig).localBridge.status().browser?.hello?.capabilities ?? [];
      // Once vendor/ carries the gesture build this block has nothing to prove; it says so instead of failing.
      if (BRIDGE_GESTURE_VERBS.every((verb) => listed.includes(verb))) {
        console.warn(
          '[user-gestures.real] the carried build already has the gesture verbs; older-build check skipped',
        );
        return;
      }
      const run = `${RUN}-old`;
      const tab = await UserTab.open(
        (rigged as Rig).bridge,
        `${fixtures.base}/dnd.html?run=${run}`,
      );
      expect(tab.gestures).toBe(false);
      const page = await tab.snapshot();
      const ref = page.elements[0]?.ref ?? 'e1';
      const actions: TargetAction[] = [
        { kind: 'hover', ref },
        { kind: 'double_click', ref },
        { kind: 'right_click', ref },
        { kind: 'click_at', x: 10, y: 10 },
        { kind: 'drag', ref, to: { x: 500, y: 100 } },
        { kind: 'drag_move', x: 10, y: 10, release: true },
        { kind: 'set_value', ref, value: 1 },
      ];
      for (const action of actions) {
        const outcome = await tab.act(action);
        expect(outcome, action.kind).toMatchObject({ ok: false, unsupported: true });
        expect(outcome.error).toContain('unsupported_on_backend');
      }
      const shot = await tab.screenshot({ pointer: { x: 10, y: 10 } });
      expect(shot.mimeType).toBe('image/png');
      expect(fixtures.reports.filter((report) => report.run === run)).toEqual([]);
      console.log('[user-gestures.real] RESULT {"task":"older-extension","pass":true}');
      await tab.close();
    }, 60_000);
  },
);
