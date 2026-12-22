/**
 * One tab of the person's own Chrome (`user` backend), opened by this session in the background inside the bridge's
 * "Marley" tab group, and driven only through the bridge's non-evaluate verbs. It never adopts a tab the person
 * already had, never focuses Chrome, and closes only the tab it opened.
 *
 * Code guards on top of the task engine's (which every backend gets): a secret field (password, one-time code, or a
 * value the bridge masked) is never typed into, clicked or used by any gesture, even by a direct `browser.session.act`;
 * the bridge's own local `type` verb does not refuse those (its gesture verbs do).
 *
 * Mouse gestures (hover, double/right click, click at a point, drag with hold, sliders) go through the extension's
 * chrome.debugger verbs (chrome-extension/gestures.js): CDP mouse events in that tab, never the person's own pointer.
 * They are offered only when the extension listed every gesture verb in its hello at connect; an older build gets
 * `unsupported_on_backend` for each, as before.
 */
import { markTextScript, type MarkTextResult } from '../page/mark-text.js';
import { pointAtScript, type PointAtMark, type PointAtResult } from '../page/point-at.js';
import { readFile, unlink } from 'node:fs/promises';
import { isSecret } from '../engine/guards.js';
import type {
  ActOutcome,
  PointerMark,
  ScreencastFrameMeta,
  ScreencastHandle,
  ScreencastOptions,
  ScreenshotOptions,
  Shot,
  Snapshot,
  SnapshotElement,
  Target,
  TargetAction,
} from '../target.js';
import { editsText, unsupportedOn } from '../target.js';
import {
  BRIDGE_GESTURE_VERBS,
  BridgeError,
  type BridgeClient,
  type BridgeSnapshot,
  type BridgeStatus,
  type BridgeTab,
} from './bridge.js';
import {
  crop,
  decodePng,
  drawGrid,
  drawMarks,
  drawRing,
  encodeJpeg,
  encodePng,
  resize,
  scaleTo,
  type Mark,
} from './image.js';
import { startScreencast } from './screencast.js';
import { bridgeToSnapshot } from './snapshot.js';

/** The bridge's caps are 50 000 characters and 1 000 elements; a decision needs far less. */
const SNAPSHOT_TEXT = 8_000;
const SNAPSHOT_ELEMENTS = 300;
const FULL_TEXT = 50_000;
const LOAD_WAIT_MS = 10_000;
const LOAD_POLL_MS = 300;
const MAX_WAIT_MS = 10_000;
/** A grid screenshot's longer side and JPEG quality when the caller names none (as the managed tab captures it). */
const GRID_WIDTH = 768;
const GRID_QUALITY = 80;

/** An answer of a gesture verb (chrome-extension/gestures.js). */
interface GestureAnswer {
  readonly ok?: boolean;
  readonly x?: number;
  readonly y?: number;
  readonly url?: string;
  readonly loading?: boolean;
  readonly held?: { readonly x?: number; readonly y?: number };
  readonly now?: number;
}

export interface UserTabDeps {
  readonly readFile?: (path: string) => Promise<Buffer>;
  readonly removeFile?: (path: string) => Promise<void>;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}

export class UserTab implements Target {
  readonly backend = 'user';
  private last: Snapshot | null = null;
  private closed = false;
  /** Where a drag holds the mouse button down (viewport CSS pixels), until drag_move releases it or it is cancelled. */
  private held: { x: number; y: number } | null = null;
  private lastPointer: PointerMark | null = null;
  private readonly read: (path: string) => Promise<Buffer>;
  private readonly remove: (path: string) => Promise<void>;
  private readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;

  private constructor(
    private bridge: BridgeClient,
    readonly tabId: number,
    deps: UserTabDeps,
    /** True when the extension listed every gesture verb in its hello (read once, when the tab opens). */
    readonly gestures: boolean = false,
  ) {
    this.read = deps.readFile ?? ((file) => readFile(file));
    this.remove = deps.removeFile ?? ((file) => unlink(file));
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.now = deps.now ?? Date.now;
  }

  /** Opens `url` in a new background tab of the bridge's tab group. Chrome is never brought to the front. */
  static async open(bridge: BridgeClient, url: string, deps: UserTabDeps = {}): Promise<UserTab> {
    if (!/^https?:\/\//i.test(url))
      throw new Error('BROWSER_BAD_INPUT: the user backend opens only http(s) addresses');
    const gestures = await offersGestures(bridge);
    const tab = await bridge.call<BridgeTab>('browserbridge.tabs.open', { url, active: false });
    if (!Number.isInteger(tab.tabId))
      throw new BridgeError('failed', 'tabs.open returned no tabId');
    return new UserTab(bridge, tab.tabId, deps, gestures);
  }

  /** Where the automation's mouse last went in this tab (a gesture's point); the plain click verb reports none. */
  get pointer(): PointerMark | null {
    return this.lastPointer;
  }

  get description(): string {
    return `the person's own Chrome, tab ${String(this.tabId)} of the Marley group`;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /** Later calls go through the bridge client of the invocation that asks, so the host applies that caller's policy. */
  rebind(bridge: BridgeClient): void {
    this.bridge = bridge;
  }

  /** The live panel's address bar: what the newest snapshot saw (no extra bridge call into the person's Chrome). */
  location(): Promise<{ url: string; title: string }> {
    return Promise.resolve({ url: this.last?.url ?? '', title: this.last?.title ?? '' });
  }

  async snapshot(): Promise<Snapshot> {
    const raw = await this.call<BridgeSnapshot>('browserbridge.snapshot', {
      tabId: this.tabId,
      maxText: SNAPSHOT_TEXT,
      maxElements: SNAPSHOT_ELEMENTS,
      ...(this.gestures ? { gestures: true } : {}),
    });
    this.last = bridgeToSnapshot(raw);
    return this.last;
  }

  async act(action: TargetAction): Promise<ActOutcome> {
    try {
      return await this.perform(action);
    } catch (error) {
      // A failed step is an outcome the engine counts; a dead bridge shows up as the next snapshot's error.
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  private async perform(action: TargetAction): Promise<ActOutcome> {
    // While a drag holds the button, only moving it (or letting it go) can happen: anything else would act mid-drag.
    if (this.held && action.kind !== 'drag_move')
      return {
        ok: false,
        error: 'drag-held: a drag holds the mouse button; finish it with drag_move (release: true)',
      };
    switch (action.kind) {
      case 'navigate': {
        if (!/^https?:\/\//i.test(action.url))
          return { ok: false, error: 'navigate-refused: only http(s) addresses' };
        await this.call('browserbridge.tabs.navigate', { tabId: this.tabId, url: action.url });
        return { ok: true, navigated: true };
      }
      case 'back':
      case 'forward':
      case 'reload':
        await this.call('browserbridge.tabs.navigate', { tabId: this.tabId, url: action.kind });
        return { ok: true, navigated: true };
      case 'press': {
        // The bridge cannot say which field has focus: a key that edits text is refused while the page shows any
        // secret field (the person's password stays theirs).
        if (editsText(action.key) && (this.last?.elements ?? []).some(isSecret))
          return {
            ok: false,
            error:
              'secret-field: this page has a password or code field; the person types there themselves',
          };
        const before = this.last?.url ?? '';
        await this.call('browserbridge.key', {
          tabId: this.tabId,
          key: action.key === 'Space' ? ' ' : action.key,
          ...(action.modifiers.length ? { modifiers: action.modifiers } : {}),
        });
        return { ok: true, navigated: action.key === 'Enter' ? await this.settle(before) : false };
      }
      case 'upload':
        // The Chrome extension takes no uploads (its README).
        return unsupportedOn('user', action.kind);
      case 'hover':
      case 'double_click':
      case 'right_click':
      case 'click_at':
      case 'drag':
      case 'drag_move':
      case 'set_value':
        // An extension older than the gesture verbs: decided from its hello at connect, never tried.
        if (!this.gestures) return unsupportedOn('user', action.kind);
        try {
          return await this.gesture(action);
        } catch (error) {
          // A verb the connected extension turned out not to have (it was replaced since the tab opened).
          if (error instanceof BridgeError && error.code === 'unsupported')
            return unsupportedOn('user', action.kind);
          throw error;
        }
      case 'wait':
        await this.sleep(Math.min(Math.max(action.ms, 0), MAX_WAIT_MS));
        return { ok: true };
      case 'scroll': {
        const height = this.last?.viewport.h ?? 800;
        const dy = Math.round(height * 0.8) * (action.direction === 'up' ? -1 : 1);
        await this.call('browserbridge.scroll', { tabId: this.tabId, dy });
        return { ok: true };
      }
      case 'select':
        // The bridge reports no <select> options and has no select verb yet (see the README's user backend section).
        return {
          ok: false,
          error: 'select-unsupported: the user backend cannot pick a <select> option yet',
        };
      case 'click':
      case 'submit':
      case 'type': {
        const element = this.element(action.ref);
        if (!element)
          return { ok: false, error: `unknown-ref: ${action.ref}; take a new snapshot` };
        if (isSecret(element))
          return {
            ok: false,
            error: 'secret-field: a password or code field of the person; they type it themselves',
          };
        if (action.kind === 'type') {
          if (element.kind !== 'fill') return { ok: false, error: `not-editable: ${action.ref}` };
          await this.call('browserbridge.type', {
            tabId: this.tabId,
            ref: element.node,
            text: action.text,
            clear: true,
          });
          return { ok: true };
        }
        const before = this.last?.url ?? '';
        if (action.kind === 'submit' && element.kind === 'fill') {
          await this.call('browserbridge.type', {
            tabId: this.tabId,
            ref: element.node,
            text: '',
            submit: true,
          });
          return { ok: true, navigated: await this.settle(before) };
        }
        const clicked = await this.call<{ clicked?: boolean; url?: string; loading?: boolean }>(
          'browserbridge.click',
          { tabId: this.tabId, ref: element.node },
        );
        if (clicked.clicked === false) return { ok: false, error: 'click-failed' };
        return { ok: true, navigated: await this.settle(before, clicked) };
      }
      default:
        return { ok: false, error: 'unknown-action' };
    }
  }

  private async gesture(
    action: Extract<
      TargetAction,
      {
        kind:
          | 'hover'
          | 'double_click'
          | 'right_click'
          | 'click_at'
          | 'drag'
          | 'drag_move'
          | 'set_value';
      }
    >,
  ): Promise<ActOutcome> {
    const before = this.last?.url ?? '';
    if (action.kind === 'click_at') {
      const answer = await this.call<GestureAnswer>('browserbridge.clickAt', {
        tabId: this.tabId,
        x: action.x,
        y: action.y,
      });
      this.mark(action.x, action.y);
      return { ok: true, navigated: await this.settle(before, answer) };
    }
    if (action.kind === 'drag_move') {
      if (!this.held) return { ok: false, error: 'no-drag: no drag holds the mouse button' };
      const release = action.release === true;
      let answer: GestureAnswer;
      try {
        answer = await this.call<GestureAnswer>('browserbridge.dragMove', {
          tabId: this.tabId,
          x: action.x,
          y: action.y,
          release,
        });
      } catch (error) {
        // The extension let go itself (the tab reloaded, the debugger detached): nothing is held any more.
        if (error instanceof BridgeError && error.bridgeCode === 'no-drag') this.held = null;
        throw error;
      }
      if (!release) {
        this.held = {
          x: Number(answer.held?.x ?? action.x),
          y: Number(answer.held?.y ?? action.y),
        };
        this.mark(this.held.x, this.held.y);
        return { ok: true };
      }
      this.held = null;
      this.mark(action.x, action.y);
      return { ok: true, navigated: await this.settle(before, answer) };
    }
    const element = this.element(action.ref);
    if (!element) return { ok: false, error: `unknown-ref: ${action.ref}; take a new snapshot` };
    const target =
      action.kind === 'drag' && 'ref' in action.to ? this.element(action.to.ref) : undefined;
    if (action.kind === 'drag' && 'ref' in action.to && !target)
      return { ok: false, error: `unknown-ref: ${action.to.ref}; take a new snapshot` };
    if (isSecret(element) || (target && isSecret(target)))
      return {
        ok: false,
        error: 'secret-field: a password or code field of the person; they use it themselves',
      };
    switch (action.kind) {
      case 'hover': {
        const answer = await this.call<GestureAnswer>('browserbridge.hover', {
          tabId: this.tabId,
          ref: element.node,
        });
        this.markAnswer(answer);
        return { ok: true };
      }
      case 'double_click': {
        const answer = await this.call<GestureAnswer>('browserbridge.dblclick', {
          tabId: this.tabId,
          ref: element.node,
        });
        this.markAnswer(answer);
        return { ok: true, navigated: await this.settle(before, answer) };
      }
      case 'right_click': {
        const answer = await this.call<GestureAnswer>('browserbridge.contextmenu', {
          tabId: this.tabId,
          ref: element.node,
        });
        this.markAnswer(answer);
        return { ok: true };
      }
      case 'drag': {
        const hold = action.hold === true;
        const answer = await this.call<GestureAnswer>('browserbridge.drag', {
          tabId: this.tabId,
          ref: element.node,
          to: 'ref' in action.to ? { ref: target?.node } : { x: action.to.x, y: action.to.y },
          ...(hold ? { hold: true } : {}),
        });
        if (hold) {
          this.held = { x: Number(answer.held?.x) || 0, y: Number(answer.held?.y) || 0 };
          this.mark(this.held.x, this.held.y);
          return { ok: true };
        }
        return { ok: true, navigated: await this.settle(before, answer) };
      }
      case 'set_value': {
        await this.call<GestureAnswer>('browserbridge.setValue', {
          tabId: this.tabId,
          ref: element.node,
          value: action.value,
        });
        return { ok: true };
      }
      default:
        return { ok: false, error: 'unknown-action' };
    }
  }

  private mark(x: number, y: number): void {
    this.lastPointer = { x, y, at: this.now() };
  }

  private markAnswer(answer: GestureAnswer): void {
    if (typeof answer.x === 'number' && typeof answer.y === 'number') this.mark(answer.x, answer.y);
  }

  /** A drag nobody finished (a cancelled task, a caller that walked away) is cancelled in the page, never dropped. */
  async release(): Promise<void> {
    if (!this.held) return;
    this.held = null;
    if (this.closed) return;
    await this.call('browserbridge.dragCancel', { tabId: this.tabId }).catch(() => undefined);
  }

  /** After a click or Enter: wait (bounded) while the tab loads; true when its address changed. */
  private async settle(
    before: string,
    seen: { url?: string; loading?: boolean } = { loading: true },
  ): Promise<boolean> {
    let url = seen.url ?? before;
    let loading = seen.loading === true;
    const deadline = this.now() + LOAD_WAIT_MS;
    while (loading && this.now() < deadline) {
      await this.sleep(LOAD_POLL_MS);
      const listed = await this.call<{
        tabs?: readonly { tabId?: number; url?: string; loading?: boolean }[];
      }>('browserbridge.tabs.list', {});
      const tab = listed.tabs?.find((entry) => entry.tabId === this.tabId);
      if (!tab) break;
      url = tab.url ?? url;
      loading = tab.loading === true;
    }
    return url !== before;
  }

  async screenshot(options: ScreenshotOptions = {}): Promise<Shot> {
    const { png, cssWidth } = await this.capture();
    if (options.grid && this.gestures) {
      // The pointing grid (engine/point.ts): drawn on the image, never on the person's page.
      const grid = options.grid;
      const full = decodePng(png);
      const scale = cssWidth > 0 ? full.width / cssWidth : 1;
      const region = crop(full, grid.x * scale, grid.y * scale, grid.w * scale, grid.h * scale);
      const longest = options.width ?? GRID_WIDTH;
      const ratio = longest / Math.max(grid.w, grid.h);
      const image = resize(
        region,
        Math.max(1, Math.round(grid.w * ratio)),
        Math.max(1, Math.round(grid.h * ratio)),
      );
      drawGrid(image, grid.cols, grid.rows);
      return {
        data: encodeJpeg(image, options.quality ?? GRID_QUALITY).toString('base64'),
        mimeType: 'image/jpeg',
      };
    }
    const marks = (options.marks ?? []).flatMap((element): Mark[] =>
      element.box && !element.offscreen ? [{ ref: element.ref, box: element.box }] : [],
    );
    const format = options.format ?? 'png';
    const pointer = this.gestures ? options.pointer : undefined;
    if (!marks.length && !pointer && !options.width && format === 'png')
      return { data: png.toString('base64'), mimeType: 'image/png' };
    let image = decodePng(png);
    const scale = cssWidth > 0 ? image.width / cssWidth : 1;
    if (marks.length) drawMarks(image, marks, scale);
    // A held drag shows nothing at the pointer: the ring and its tag say where the held item is (engine/point.ts).
    if (pointer) drawRing(image, pointer.x * scale, pointer.y * scale, scale);
    if (options.width) image = scaleTo(image, options.width);
    return format === 'jpeg'
      ? {
          data: encodeJpeg(image, options.quality ?? 70).toString('base64'),
          mimeType: 'image/jpeg',
        }
      : { data: encodePng(image).toString('base64'), mimeType: 'image/png' };
  }

  /** The bridge writes its PNG to a file of its own; it is read once and removed (a picture of the person's page). */
  async capture(): Promise<{ png: Buffer; cssWidth: number }> {
    const shot = await this.call<{ path?: string; width?: number }>('browserbridge.screenshot', {
      tabId: this.tabId,
    });
    if (typeof shot.path !== 'string' || !shot.path)
      throw new BridgeError('failed', 'screenshot returned no file');
    try {
      return { png: await this.read(shot.path), cssWidth: Number(shot.width) || 0 };
    } finally {
      await this.remove(shot.path).catch(() => undefined);
    }
  }

  async fullText(): Promise<string> {
    const raw = await this.call<BridgeSnapshot>('browserbridge.snapshot', {
      tabId: this.tabId,
      maxText: FULL_TEXT,
      maxElements: 1,
    });
    return raw.text;
  }

  screencast(
    opts: ScreencastOptions,
    onFrame: (jpegBase64: string, meta: ScreencastFrameMeta) => void,
  ): Promise<ScreencastHandle> {
    return startScreencast(
      {
        bridge: this.bridge,
        tabId: this.tabId,
        capture: () => this.capture(),
        sleep: this.sleep,
        now: this.now,
        isClosed: () => this.closed,
      },
      opts,
      onFrame,
    );
  }

  /** Selects and marks text on the page with the fixed script of mark-text.ts (browser.live's select_text). */
  async markText(text: string): Promise<MarkTextResult> {
    const answer = await this.call<{ value?: MarkTextResult | null }>('browserbridge.markText', {
      tabId: this.tabId,
      expression: markTextScript(text),
    });
    return answer.value ?? { found: false };
  }

  /** Draws boxes with a few words over the page with the fixed script of point-at.ts (browser.live's point_at). */
  async pointAt(marks: readonly PointAtMark[]): Promise<PointAtResult> {
    const answer = await this.call<{ value?: PointAtResult | null }>('browserbridge.pointAt', {
      tabId: this.tabId,
      expression: pointAtScript(marks),
    });
    return answer.value ?? { shown: [], missing: marks.map(({ text }) => text) };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    await this.release();
    this.closed = true;
    await this.bridge
      .call('browserbridge.tabs.close', { tabId: this.tabId })
      .catch(() => undefined);
  }

  private element(ref: string): SnapshotElement | undefined {
    return this.last?.elements.find((element) => element.ref === ref);
  }

  private async call<T = Record<string, unknown>>(
    name: string,
    input: Record<string, unknown>,
  ): Promise<T> {
    try {
      return await this.bridge.call<T>(name, input);
    } catch (error) {
      // The person closed the tab or took it out of the group: this session is over.
      if (error instanceof BridgeError && error.code === 'no_tab') this.closed = true;
      throw error;
    }
  }
}

/**
 * True when the connected extension listed every gesture verb in its hello. Read from the bridge's status, which holds
 * what the extension said about itself at connect; a build without the list (older than the verbs), no browser, or a
 * status that fails all mean no gestures: each is then `unsupported_on_backend`, never a call that fails mid-task.
 */
async function offersGestures(bridge: BridgeClient): Promise<boolean> {
  try {
    const status = await bridge.call<BridgeStatus>('browserbridge.status', {});
    const listed = status.browser?.hello?.capabilities;
    return Array.isArray(listed) && BRIDGE_GESTURE_VERBS.every((verb) => listed.includes(verb));
  } catch {
    return false;
  }
}
