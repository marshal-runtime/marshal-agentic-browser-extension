/**
 * One tab of a Chrome this extension started (`managed` backend), driven with CDP over the launcher's pipe. Input is
 * real (Input.dispatchMouseEvent / insertText / dispatchKeyEvent), so the page sees trusted events. Nothing here
 * intercepts requests (no Fetch domain, no request interception): a `visitor` tab only ever observes. The one exception
 * is a proxy that needs a login (proxy-login.ts): there every request passes through us, unchanged.
 *
 * Step-by-step extras for browser.session.*: JavaScript dialogs are tracked (an action that opens one returns it, and
 * every page read refuses with BROWSER_DIALOG_OPEN until it is answered, instead of hanging); console and network
 * entries are collected only after `observe` asks (Runtime.enable is a known automation tell, so it is never on by
 * default); an upload sets files through Chrome's file chooser, never a native dialog.
 */
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { DEAD_PROXY, sleep, type ChromeLauncher, type ChromeProcess } from './launcher.js';
import { askForLogins } from './proxy-login.js';
import type { CdpConnection } from './cdp.js';
import { ScreencastHub } from './screencast.js';
import { SNAPSHOT_SCRIPT } from '../page/snapshot-script.js';
import {
  asExpression,
  drawMarksScript,
  focusAndClearScript,
  focusScript,
  FULL_TEXT_SCRIPT,
  jsClickScript,
  pointScript,
  REMOVE_MARKS_SCRIPT,
  selectScript,
} from '../page/scripts.js';
import { isRawSnapshot, toSnapshot } from '../page/to-snapshot.js';
import {
  drawGridScript,
  drawPointerScript,
  rectScript,
  sliderScript,
  sliderValueScript,
} from '../page/gesture-scripts.js';
import { isSecret } from '../engine/guards.js';
import type {
  ActOutcome,
  ManagedProfile,
  ScreencastFrameMeta,
  ScreencastHandle,
  ScreencastOptions,
  ScreenshotOptions,
  Shot,
  Snapshot,
  Target,
  TargetAction,
  LogEntry,
  LogKind,
  Modifier,
  PageDialog,
  PageLocation,
  PanelFit,
  PanelInput,
  PointerEvent,
  PointerMark,
  PressKey,
  Still,
  Viewport,
} from '../target.js';
import { CAPTURE_MAX_CSS, editsText, isPressChar, type PressChar } from '../target.js';

const VIEWPORT = { width: 1280, height: 800 } as const;
const NAVIGATION_TIMEOUT_MS = 20_000;
/**
 * A page read to its end is there to be used, though pictures, ads and trackers may hold its load event back for many
 * seconds more. This is how long its last scripts get to finish before it counts as loaded.
 */
const READ_GRACE_MS = 400;
/**
 * Settling after an action, by events instead of fixed sleeps (they cost 850 ms per click). An action is settled when
 * a navigation it started has loaded, no request it started (document, fetch, XHR, script) is still open, and the DOM
 * has not changed for QUIET_MS. A page that keeps changing (an animation, a ticker) is taken as it is after
 * DOM_QUIET_MAX_MS; requests the action started are waited for at most SETTLE_MAX_MS in all.
 */
const QUIET_MS = 50;
const DOM_QUIET_MAX_MS = 300;
const SETTLE_MAX_MS = 2_000;
/** back/forward are known to navigate: how long one gets to start before the action counts as not navigating. */
const EXPECTED_NAVIGATION_MS = 1_000;
/** Request types whose answer can change the page an action acts on (not images, fonts, beacons or sockets). */
const PAGE_REQUESTS: ReadonlySet<string> = new Set(['Document', 'XHR', 'Fetch', 'Script']);
const INFLIGHT_LIMIT = 500;
/** In the page: resolves once the DOM has been unchanged for the quiet window, or after the cap. */
const DOM_QUIET_EXPRESSION = `new Promise((done) => {
  const started = performance.now();
  let last = started;
  const observer = new MutationObserver(() => { last = performance.now(); });
  observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  const check = () => {
    const now = performance.now();
    if (now - last >= ${String(QUIET_MS)} || now - started >= ${String(DOM_QUIET_MAX_MS)}) { observer.disconnect(); done(true); }
    else setTimeout(check, Math.max(5, ${String(QUIET_MS)} - (now - last)));
  };
  setTimeout(check, ${String(QUIET_MS)});
})`;
/** A still for the live panel: PNG while it stays small, else a high-quality JPEG; never more than this (base64). */
const STILL_PNG_MAX_CHARS = 1_600_000;
const STILL_MAX_CHARS = 2_800_000;
/**
 * A still that Chrome does not answer within this long is given up (the frame it was to replace is shown). Chrome
 * never answers a capture when the page navigates under it; without the bound, the capture would hold every later
 * screenshot and resize for the 30 s call timeout.
 */
const STILL_TIMEOUT_MS = 1_500;
/** Frames are held back this long after the decision marks leave the page (a frame in flight may still show them). */
const MARKS_GRACE_MS = 120;
/**
 * Listener types that tell the page reader what an element without a role answers to (snapshot-script.ts, e). Read
 * with CDP DOMDebugger.getEventListeners over the whole document in one call (1-6 ms on the gesture fixtures).
 */
const LISTENER_GESTURES: Readonly<Record<string, string>> = {
  click: 'click',
  mouseup: 'click',
  pointerup: 'click',
  dblclick: 'dblclick',
  contextmenu: 'contextmenu',
  mouseenter: 'hover',
  mouseover: 'hover',
  pointerenter: 'hover',
  pointerover: 'hover',
  mousedown: 'drag',
  pointerdown: 'drag',
  touchstart: 'drag',
  dragstart: 'drag',
};
/** Elements whose listeners are handed to the page reader at most (a page of thousands of handlers stays bounded). */
const LISTENER_NODES_MAX = 400;
/** Moves between the press and the release of a drag, and the pause between them (pages that read moves per frame). */
const DRAG_STEPS = 8;
const DRAG_STEP_MS = 12;
/** Key presses a slider gets at most to reach its value. */
const SLIDER_KEYS_MAX = 400;
/** Width Chrome gives a range input's thumb (the click that brings a far value close before the keys finish it). */
const RANGE_THUMB = 16;
const LOG_LIMIT = 1_000;
const LOG_TEXT = 2_000;
const LOG_URL = 1_000;
export const UPLOAD_MAX_FILES = 10;
export const UPLOAD_MAX_BYTES = 100 * 1024 * 1024;

/** CDP key events for the named keys browser.session.act accepts (src/target.ts PRESS_KEYS). */
const KEY_EVENTS: Readonly<
  Record<PressKey, { key: string; code: string; vk: number; text?: string }>
> = {
  Enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', vk: 9 },
  Escape: { key: 'Escape', code: 'Escape', vk: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  Delete: { key: 'Delete', code: 'Delete', vk: 46 },
  Space: { key: ' ', code: 'Space', vk: 32, text: ' ' },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  Home: { key: 'Home', code: 'Home', vk: 36 },
  End: { key: 'End', code: 'End', vk: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', vk: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', vk: 34 },
};
const MODIFIER_BITS: Readonly<Record<Modifier, number>> = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };
/** The CDP key event for one printable character (US layout key codes for letters and digits). */
const charEvent = (char: PressChar): { key: string; code: string; vk: number; text: string } => {
  const upper = char.toUpperCase();
  const letter = upper >= 'A' && upper <= 'Z';
  const digit = char >= '0' && char <= '9';
  return {
    key: char,
    code: letter ? `Key${upper}` : digit ? `Digit${char}` : '',
    vk: letter || digit ? upper.charCodeAt(0) : 0,
    text: char,
  };
};

/** Whether the focused element (through same-origin frames and open shadow roots) is a secret field. */
export const FOCUSED_SECRET_SCRIPT = `
let el = document.activeElement;
for (let hops = 0; el && hops < 10; hops++) {
  if ((el.tagName === 'IFRAME' || el.tagName === 'FRAME')) { try { el = el.contentDocument.activeElement; continue; } catch (e) { break; } }
  if (el.shadowRoot && el.shadowRoot.activeElement) { el = el.shadowRoot.activeElement; continue; }
  break;
}
if (!el || !el.getAttribute) return false;
const tokens = ['current-password', 'new-password', 'one-time-code', 'cc-number', 'cc-csc', 'cc-exp'];
return el.type === 'password' || String(el.getAttribute('autocomplete') || '').toLowerCase().split(/\\s+/).some(t => tokens.includes(t));`;

/** The page's file inputs in the top document and open shadow roots (they are not in the snapshot). */
const FILE_INPUTS_EXPRESSION = `(() => {
  const found = [];
  const walk = (root) => { for (const el of root.querySelectorAll('*')) { if (el.tagName === 'INPUT' && el.type === 'file') found.push(el); if (el.shadowRoot) walk(el.shadowRoot); } };
  walk(document);
  return found;
})()`;

export class DialogOpen extends Error {
  constructor(readonly dialog: PageDialog) {
    super(
      `BROWSER_DIALOG_OPEN: a ${dialog.type} dialog is open ("${dialog.message.slice(0, 200)}"); answer it with browser.session.dialog`,
    );
  }
}

export class ManagedTab implements Target {
  readonly backend = 'managed';
  private last: Snapshot | null = null;
  private closed = false;
  // The page's CSS viewport, for scrolling by a screenful (browser.session.viewport changes it).
  private viewportWidth: number = VIEWPORT.width;
  private viewportHeight: number = VIEWPORT.height;
  /** The pixel ratio the live panel asked for (fitToPanel); screenshots are scaled back so their size never depends on who watches. */
  private panelScale = 1;
  /** The caller's own pixel ratio (browser.session.viewport), which screenshots keep. */
  private callerScale = 1;
  /** The caller set the viewport: the live panel never resizes it. */
  private pinned = false;
  private panelFitted = false;
  /** Above zero while the decision marks are drawn on the page, and until when frames stay held back after. */
  private marking = 0;
  private marksUntil = 0;
  private lastPointer: PointerMark | null = null;
  /** The managed tab does every gesture kind and the pointing grid (target.ts GESTURE_KINDS). */
  readonly gestures = true;
  /** A drag whose button is still down (drag with hold), and Chrome's drag data when it intercepted an HTML drag. */
  private held: { x: number; y: number; data?: Record<string, unknown> } | null = null;
  private hub: ScreencastHub | null = null;
  private dialog: PageDialog | null = null;
  private readonly dialogWaiters = new Set<(dialog: PageDialog) => void>();
  private readonly observing = new Set<LogKind>();
  private entries: LogEntry[] = [];
  private dropped = 0;
  /** In-flight requests by id, to stamp their status or failure on the entry already recorded. */
  private readonly requests = new Map<string, { status?: number; failed?: string }>();
  /**
   * Bumped each time the main frame asks for, starts or commits a navigation to another document (a late one too: a
   * click handler that fetches, then sets location). A snapshot remembers the value it was taken at (changedSince).
   */
  private navigations = 0;
  /** Bumped by the above and by same-document URL changes (pushState, a hash): what settling waits out. */
  private pageMoves = 0;
  private loading = false;
  private readonly loadWaiters = new Set<() => void>();
  private readTimer: ReturnType<typeof setTimeout> | undefined;
  /** Open requests that can change the page, by id, with when they started. */
  private readonly inflight = new Map<string, number>();
  private readonly snapshotNavigations = new WeakMap<Snapshot, number>();
  private readonly offEvents: () => void;

  private constructor(
    readonly profile: ManagedProfile,
    private readonly process: ChromeProcess,
    private readonly sessionId: string,
    private readonly targetId: string,
    private readonly browserContextId: string | undefined,
    private readonly frameId: string,
  ) {
    this.offEvents = process.connection.onEvent((event) => {
      if (event.sessionId !== sessionId) return;
      this.onEvent(event.method, event.params);
    });
  }

  private onEvent(method: string, params: Readonly<Record<string, unknown>>): void {
    switch (method) {
      case 'Page.javascriptDialogOpening': {
        const dialog: PageDialog = {
          type: typeof params['type'] === 'string' ? params['type'] : 'alert',
          message: typeof params['message'] === 'string' ? params['message'] : '',
          ...(typeof params['defaultPrompt'] === 'string' && params['defaultPrompt']
            ? { defaultPrompt: params['defaultPrompt'] }
            : {}),
          ...(typeof params['url'] === 'string' ? { url: params['url'] } : {}),
        };
        this.dialog = dialog;
        for (const waiter of [...this.dialogWaiters]) waiter(dialog);
        return;
      }
      case 'Page.javascriptDialogClosed':
        this.dialog = null;
        return;
      case 'Runtime.consoleAPICalled': {
        if (!this.observing.has('console')) return;
        const args =
          (params['args'] as
            | { value?: unknown; description?: string; type?: string }[]
            | undefined) ?? [];
        const text = args
          .map((arg) =>
            arg.value !== undefined
              ? typeof arg.value === 'string'
                ? arg.value
                : JSON.stringify(arg.value)
              : (arg.description ?? arg.type ?? ''),
          )
          .join(' ');
        this.record({
          kind: 'console',
          at: Date.now(),
          level: typeof params['type'] === 'string' ? params['type'] : 'log',
          text: text.slice(0, LOG_TEXT),
        });
        return;
      }
      case 'Runtime.exceptionThrown': {
        if (!this.observing.has('console')) return;
        const details = params['exceptionDetails'] as
          | { text?: string; url?: string; exception?: { description?: string } }
          | undefined;
        this.record({
          kind: 'console',
          at: Date.now(),
          level: 'exception',
          text: (details?.exception?.description ?? details?.text ?? 'exception').slice(
            0,
            LOG_TEXT,
          ),
          ...(details?.url ? { url: details.url.slice(0, LOG_URL) } : {}),
        });
        return;
      }
      case 'Log.entryAdded': {
        if (!this.observing.has('console')) return;
        const entry = params['entry'] as
          | { level?: string; text?: string; url?: string }
          | undefined;
        this.record({
          kind: 'console',
          at: Date.now(),
          level: entry?.level ?? 'info',
          text: (entry?.text ?? '').slice(0, LOG_TEXT),
          ...(entry?.url ? { url: entry.url.slice(0, LOG_URL) } : {}),
        });
        return;
      }
      case 'Page.frameRequestedNavigation':
      case 'Page.frameNavigated': {
        const frame =
          method === 'Page.frameNavigated'
            ? (params['frame'] as { id?: string; parentId?: string } | undefined)
            : { id: params['frameId'] as string };
        if (frame?.id === this.frameId && !frame.parentId) this.moved(true);
        return;
      }
      case 'Page.navigatedWithinDocument':
        if (params['frameId'] === this.frameId) this.moved(false);
        return;
      case 'Page.frameStartedLoading':
        if (params['frameId'] !== this.frameId) return;
        this.loading = true;
        this.moved(true);
        return;
      case 'Page.frameStoppedLoading':
        if (params['frameId'] === this.frameId) this.stoppedLoading();
        return;
      case 'Page.loadEventFired':
        this.stoppedLoading();
        return;
      case 'Page.domContentEventFired': {
        const { navigations } = this;
        clearTimeout(this.readTimer);
        this.readTimer = setTimeout(() => {
          if (this.navigations === navigations) this.stoppedLoading();
        }, READ_GRACE_MS);
        return;
      }
      case 'Network.requestWillBeSent': {
        if (typeof params['type'] === 'string' && PAGE_REQUESTS.has(params['type'])) {
          this.inflight.set(String(params['requestId']), Date.now());
          if (this.inflight.size > INFLIGHT_LIMIT) {
            const oldest = this.inflight.keys().next().value;
            if (oldest !== undefined) this.inflight.delete(oldest);
          }
        }
        if (!this.observing.has('network')) return;
        const request = params['request'] as { url?: string; method?: string } | undefined;
        const outcome: { status?: number; failed?: string } = {};
        this.requests.set(String(params['requestId']), outcome);
        this.record({
          kind: 'network',
          at: Date.now(),
          method: request?.method ?? 'GET',
          url: (request?.url ?? '').slice(0, LOG_URL),
          ...(typeof params['type'] === 'string' ? { resourceType: params['type'] } : {}),
          outcome,
        } as LogEntry);
        return;
      }
      case 'Network.responseReceived': {
        const outcome = this.requests.get(String(params['requestId']));
        const response = params['response'] as { status?: number } | undefined;
        if (outcome && typeof response?.status === 'number') outcome.status = response.status;
        return;
      }
      case 'Network.loadingFailed': {
        this.inflight.delete(String(params['requestId']));
        const outcome = this.requests.get(String(params['requestId']));
        if (outcome)
          outcome.failed = typeof params['errorText'] === 'string' ? params['errorText'] : 'failed';
        this.requests.delete(String(params['requestId']));
        return;
      }
      case 'Network.loadingFinished':
        this.inflight.delete(String(params['requestId']));
        this.requests.delete(String(params['requestId']));
        return;
      default:
        return;
    }
  }

  private record(entry: LogEntry): void {
    this.entries.push(entry);
    if (this.entries.length > LOG_LIMIT) {
      const gone = this.entries.splice(0, this.entries.length - LOG_LIMIT);
      this.dropped += gone.length;
    }
    if (this.requests.size > LOG_LIMIT) {
      const oldest = this.requests.keys().next().value;
      if (oldest !== undefined) this.requests.delete(oldest);
    }
  }

  private moved(document: boolean): void {
    if (document) this.navigations += 1;
    this.pageMoves += 1;
  }

  private stoppedLoading(): void {
    this.loading = false;
    for (const waiter of [...this.loadWaiters]) waiter();
    this.loadWaiters.clear();
  }

  /** Read through a call: the flag changes from events while an action awaits, which narrowing cannot see. */
  private isLoading(): boolean {
    return this.loading;
  }

  private untilLoaded(timeoutMs: number): Promise<void> {
    if (!this.loading) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.loadWaiters.delete(done);
        resolve();
      }, timeoutMs);
      const done = (): void => {
        clearTimeout(timer);
        resolve();
      };
      this.loadWaiters.add(done);
    });
  }

  /** A navigation to another document started in this tab after `snapshot` was taken: a decision made from it is stale. */
  changedSince(snapshot: Snapshot): boolean {
    const at = this.snapshotNavigations.get(snapshot);
    return at !== undefined && at !== this.navigations;
  }

  /** The DOM unchanged for QUIET_MS (capped). A page that is going away answers with an error: that is not quiet. */
  private async domQuiet(): Promise<void> {
    try {
      await this.send(
        'Runtime.evaluate',
        { expression: DOM_QUIET_EXPRESSION, returnByValue: true, awaitPromise: true },
        DOM_QUIET_MAX_MS + 700,
      );
    } catch {
      // a destroyed context (the page navigated) or no answer: the caller looks at the navigation state again
    }
  }

  private openRequests(since: number): number {
    let open = 0;
    for (const started of this.inflight.values()) if (started >= since) open += 1;
    return open;
  }

  /**
   * After an action: waits for what it set off (a navigation to load, its requests to answer, the DOM to go quiet),
   * by events, never a fixed sleep. `expectNavigation` (back, forward) gives a navigation time to start first.
   */
  private async settle(
    began: number,
    navigationsBefore: number,
    movesBefore: number,
    expectNavigation = false,
  ): Promise<ActOutcome> {
    if (expectNavigation && this.pageMoves === movesBefore) {
      const deadline = Date.now() + EXPECTED_NAVIGATION_MS;
      while (this.pageMoves === movesBefore && Date.now() < deadline) await sleep(10);
    }
    const deadline = began + SETTLE_MAX_MS;
    let seen = this.pageMoves;
    let navigated = this.navigations !== navigationsBefore;
    for (let rounds = 0; rounds < 8; rounds += 1) {
      if (this.loading) {
        navigated = true;
        await this.untilLoaded(NAVIGATION_TIMEOUT_MS);
      }
      seen = this.pageMoves;
      await this.domQuiet();
      if (this.navigations !== navigationsBefore) navigated = true;
      // A navigation that started during the quiet window: wait for it, then for quiet again.
      if (this.loading || this.pageMoves !== seen) continue;
      if (this.openRequests(began) === 0 || Date.now() >= deadline) break;
      while (this.openRequests(began) > 0 && Date.now() < deadline && !this.isLoading())
        await sleep(10);
    }
    return { ok: true, navigated };
  }

  /** Runs `run`, but settles as soon as a dialog opens (a CDP call can block behind an open dialog). */
  private async raceDialog<T>(
    run: () => Promise<T>,
  ): Promise<{ value: T } | { dialog: PageDialog }> {
    if (this.dialog) throw new DialogOpen(this.dialog);
    let waiter: ((dialog: PageDialog) => void) | undefined;
    const opened = new Promise<{ dialog: PageDialog }>((resolve) => {
      waiter = (dialog) => {
        resolve({ dialog });
      };
      this.dialogWaiters.add(waiter);
    });
    const running = run().then((value) => ({ value }));
    running.catch(() => undefined);
    try {
      return await Promise.race([running, opened]);
    } finally {
      if (waiter) this.dialogWaiters.delete(waiter);
    }
  }

  pendingDialog(): PageDialog | null {
    return this.dialog;
  }

  async answerDialog(accept: boolean, promptText?: string): Promise<void> {
    if (!this.dialog) throw new Error('BROWSER_NO_DIALOG: no dialog is open in this session');
    await this.send('Page.handleJavaScriptDialog', {
      accept,
      ...(promptText !== undefined ? { promptText } : {}),
    });
    this.dialog = null;
  }

  async observe(kinds: readonly LogKind[]): Promise<void> {
    for (const kind of kinds) {
      if (this.observing.has(kind)) continue;
      if (kind === 'network') await this.send('Network.enable', {});
      else {
        await this.send('Runtime.enable', {});
        await this.send('Log.enable', {});
      }
      this.observing.add(kind);
    }
  }

  log(
    kinds: readonly LogKind[],
    clear: boolean,
  ): { entries: LogEntry[]; dropped: number; observing: LogKind[] } {
    const entries = this.entries
      .filter((entry) => kinds.includes(entry.kind))
      .map((entry) => {
        if (entry.kind !== 'network') return { ...entry };
        const { outcome, ...rest } = entry as LogEntry & {
          outcome?: { status?: number; failed?: string };
        };
        return {
          ...rest,
          ...(outcome?.status !== undefined ? { status: outcome.status } : {}),
          ...(outcome?.failed !== undefined ? { failed: outcome.failed } : {}),
        };
      });
    const dropped = this.dropped;
    if (clear) {
      this.entries = this.entries.filter((entry) => !kinds.includes(entry.kind));
      this.dropped = 0;
    }
    return { entries, dropped, observing: [...this.observing] };
  }

  /**
   * Captures and viewport changes run one at a time. Chrome puts back the device metrics it saw when a capture began,
   * so a resize that lands inside a capture would be undone (seen: a page left at the panel's size after the panel let
   * go, because a still was being taken).
   */
  private surfaceChain: Promise<unknown> = Promise.resolve();
  private surface<T>(run: () => Promise<T>): Promise<T> {
    const next = this.surfaceChain.then(run, run);
    this.surfaceChain = next.catch(() => undefined);
    return next;
  }

  setViewport(viewport: Viewport): Promise<void> {
    return this.surface(() => this.applyViewport(viewport));
  }

  private async applyViewport(viewport: Viewport): Promise<void> {
    const touch = viewport.touch ?? false;
    await this.send('Emulation.setDeviceMetricsOverride', {
      width: viewport.width,
      height: viewport.height,
      deviceScaleFactor: viewport.deviceScaleFactor ?? 1,
      mobile: viewport.mobile ?? false,
    });
    await this.send('Emulation.setTouchEmulationEnabled', {
      enabled: touch,
      ...(touch ? { maxTouchPoints: 5 } : {}),
    });
    this.viewportHeight = viewport.height;
    this.viewportWidth = viewport.width;
    this.callerScale = viewport.deviceScaleFactor ?? 1;
    this.panelScale = 1;
    this.pinned = true;
    this.panelFitted = false;
  }

  viewport(): { width: number; height: number; deviceScaleFactor: number; pinned: boolean } {
    return {
      width: this.viewportWidth,
      height: this.viewportHeight,
      deviceScaleFactor: this.pinned ? this.callerScale : this.panelScale,
      pinned: this.pinned,
    };
  }

  /**
   * Sizes the page to the live panel, like a browser pane: the panel's CSS size and, on a high-density screen, twice
   * the pixels. Never when the caller set the viewport. Null puts the default size back (only after a fit).
   */
  fitToPanel(fit: PanelFit | null): Promise<boolean> {
    return this.surface(() => this.applyFit(fit));
  }

  private async applyFit(fit: PanelFit | null): Promise<boolean> {
    if (this.pinned || this.closed) return false;
    if (fit === null) {
      if (!this.panelFitted) return true;
      await this.send('Emulation.setDeviceMetricsOverride', {
        width: VIEWPORT.width,
        height: VIEWPORT.height,
        deviceScaleFactor: 1,
        mobile: false,
      });
      this.viewportWidth = VIEWPORT.width;
      this.viewportHeight = VIEWPORT.height;
      this.panelScale = 1;
      this.panelFitted = false;
      return true;
    }
    await this.send('Emulation.setDeviceMetricsOverride', {
      width: fit.width,
      height: fit.height,
      deviceScaleFactor: fit.deviceScaleFactor,
      mobile: false,
    });
    this.viewportWidth = fit.width;
    this.viewportHeight = fit.height;
    this.panelScale = fit.deviceScaleFactor;
    this.panelFitted = true;
    return true;
  }

  get pointer(): PointerMark | null {
    return this.lastPointer;
  }

  get screencastConsumers(): number {
    return this.hub?.consumerCount ?? 0;
  }

  static async open(launcher: ChromeLauncher, profile: ManagedProfile): Promise<ManagedTab> {
    const process = await launcher.processFor(profile);
    const cdp = process.connection;
    let browserContextId: string | undefined;
    if (profile !== 'agent') {
      const created = await cdp.send('Target.createBrowserContext', {
        disposeOnDetach: true,
        ...(profile === 'offline'
          ? { proxyServer: DEAD_PROXY, proxyBypassList: '<-loopback>' }
          : {}),
      });
      browserContextId = String(created['browserContextId']);
    }
    const target = await cdp.send('Target.createTarget', {
      url: 'about:blank',
      ...(browserContextId ? { browserContextId } : {}),
    });
    const targetId = String(target['targetId']);
    const attached = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    const sessionId = String(attached['sessionId']);
    await cdp.send('Page.enable', {}, sessionId);
    // Request events tell settling which requests an action started (nothing is intercepted or kept beyond ids).
    await cdp.send('Network.enable', {}, sessionId);
    // Not for `offline`: its dead proxy is no one to log in to.
    if (process.proxyLogin && profile !== 'offline') await askForLogins(cdp, sessionId);
    const tree = await cdp.send('Page.getFrameTree', {}, sessionId);
    const frameId = String((tree['frameTree'] as { frame: { id: string } }).frame.id);
    if (!process.headed) {
      // Headless Chrome delivers input only to the tab it considers focused: with two tabs open (two sessions, or a
      // background task beside another), mouse-wheel events to the other one never answer. Every tab acts focused.
      await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }, sessionId);
      await cdp.send(
        'Emulation.setDeviceMetricsOverride',
        { width: VIEWPORT.width, height: VIEWPORT.height, deviceScaleFactor: 1, mobile: false },
        sessionId,
      );
    }
    // Headless Chrome names itself "HeadlessChrome"; a page should see the same browser a person would.
    if (process.userAgent.includes('HeadlessChrome')) {
      await cdp.send(
        'Emulation.setUserAgentOverride',
        { userAgent: process.userAgent.replace('HeadlessChrome', 'Chrome') },
        sessionId,
      );
    }
    return new ManagedTab(profile, process, sessionId, targetId, browserContextId, frameId);
  }

  get description(): string {
    return `managed ${this.profile} tab ${this.targetId.slice(0, 8)}`;
  }

  get isClosed(): boolean {
    return this.closed || this.process.connection.closed;
  }

  private get cdp(): CdpConnection {
    return this.process.connection;
  }

  private send(
    method: string,
    params: Readonly<Record<string, unknown>> = {},
    timeoutMs?: number,
  ): Promise<Record<string, unknown>> {
    return this.cdp.send(method, params, this.sessionId, timeoutMs);
  }

  async evaluate(body: string): Promise<unknown> {
    return this.evaluateRaw(asExpression(body));
  }

  /** A caller's expression (browser.session.evaluate): its JSON value, a promise awaited, bounded by `timeoutMs`. */
  async evaluateExpression(expression: string, timeoutMs: number): Promise<unknown> {
    const value = await this.evaluateRaw(expression, timeoutMs);
    return value === undefined ? null : value;
  }

  async html(): Promise<string> {
    const value = await this.evaluate(
      "return document.documentElement ? document.documentElement.outerHTML : '';",
    );
    return typeof value === 'string' ? value : '';
  }

  private async evaluateRaw(expression: string, timeoutMs?: number): Promise<unknown> {
    const raced = await this.raceDialog(() =>
      this.send(
        'Runtime.evaluate',
        { expression, returnByValue: true, awaitPromise: true, userGesture: true },
        timeoutMs,
      ),
    );
    if ('dialog' in raced) throw new DialogOpen(raced.dialog);
    const result = raced.value;
    const details = result['exceptionDetails'] as
      | { exception?: { description?: string }; text?: string }
      | undefined;
    if (details)
      throw new Error(
        `page script failed: ${details.exception?.description ?? details.text ?? 'exception'}`,
      );
    return (result['result'] as { value?: unknown } | undefined)?.value;
  }

  async snapshot(): Promise<Snapshot> {
    // A navigation that started after the last action settled (a late one) is loaded before the page is read.
    if (this.loading) {
      await this.untilLoaded(NAVIGATION_TIMEOUT_MS);
      await this.domQuiet();
    }
    const navigations = this.navigations;
    await this.listenerHints();
    const raw = await this.evaluate(SNAPSHOT_SCRIPT);
    if (!isRawSnapshot(raw))
      throw new Error('BROWSER_SNAPSHOT_FAILED: the snapshot script returned no page');
    this.last = toSnapshot(raw);
    this.snapshotNavigations.set(this.last, navigations);
    return this.last;
  }

  /**
   * Hands the snapshot script what each element listens for (window.__mjevHints, a Map the script reads once and
   * deletes): one DOMDebugger.getEventListeners over the document, then the listening elements resolved by backend id.
   * Optional: when any of it fails the page reader still has the on* handlers and the cursor.
   */
  private async listenerHints(): Promise<void> {
    const group = 'mjev-hints';
    try {
      const doc = await this.send('Runtime.evaluate', {
        expression: 'document',
        returnByValue: false,
        objectGroup: group,
      });
      const objectId = (doc['result'] as { objectId?: string } | undefined)?.objectId;
      if (!objectId) return;
      const found = await this.send('DOMDebugger.getEventListeners', {
        objectId,
        depth: -1,
        pierce: true,
      });
      const byNode = new Map<number, Set<string>>();
      for (const listener of (found['listeners'] as
        | { type?: string; backendNodeId?: number }[]
        | undefined) ?? []) {
        const gesture = listener.type ? LISTENER_GESTURES[listener.type] : undefined;
        if (!gesture || typeof listener.backendNodeId !== 'number') continue;
        if (!byNode.has(listener.backendNodeId) && byNode.size >= LISTENER_NODES_MAX) continue;
        const set = byNode.get(listener.backendNodeId) ?? new Set<string>();
        set.add(gesture);
        byNode.set(listener.backendNodeId, set);
      }
      if (byNode.size === 0) return;
      const entries = [...byNode.entries()];
      const resolved = await Promise.all(
        entries.map(([backendNodeId]) =>
          this.send('DOM.resolveNode', { backendNodeId, objectGroup: group })
            .then((answer) => (answer['object'] as { objectId?: string } | undefined)?.objectId)
            .catch(() => undefined),
        ),
      );
      const kept = entries.flatMap(([, gestures], index) => {
        const id = resolved[index];
        return id ? [{ id, gestures: [...gestures] }] : [];
      });
      if (kept.length === 0) return;
      await this.send('Runtime.callFunctionOn', {
        objectId,
        functionDeclaration:
          'function(kinds, ...nodes) { const m = new Map(); nodes.forEach((n, i) => { if (n && n.nodeType === 1) m.set(n, kinds[i]); }); window.__mjevHints = m; return m.size; }',
        arguments: [
          { value: kept.map((entry) => entry.gestures) },
          ...kept.map((entry) => ({ objectId: entry.id })),
        ],
        returnByValue: true,
      });
    } catch {
      // the listener hints are an extra signal; the snapshot goes on without them
    } finally {
      await this.send('Runtime.releaseObjectGroup', { objectGroup: group }).catch(() => undefined);
    }
  }

  private nodeOf(ref: string): string | null {
    return this.last?.elements.find((element) => element.ref === ref)?.node ?? null;
  }

  async act(action: TargetAction): Promise<ActOutcome> {
    if (this.dialog)
      return { ok: false, error: new DialogOpen(this.dialog).message, dialog: this.dialog };
    try {
      const raced = await this.raceDialog(() => this.perform(action));
      return 'dialog' in raced ? { ok: true, dialog: raced.dialog } : raced.value;
    } catch (error) {
      if (error instanceof DialogOpen)
        return { ok: false, error: error.message, dialog: error.dialog };
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  private async perform(action: TargetAction): Promise<ActOutcome> {
    try {
      // While a drag holds the button, only moving it (or letting it go) can happen: anything else would act mid-drag.
      if (this.held && action.kind !== 'drag_move')
        return {
          ok: false,
          error:
            'drag-held: a drag holds the mouse button; finish it with drag_move (release: true)',
        };
      switch (action.kind) {
        case 'click_at':
          return await this.settleAfter(() => this.clickAt(action.x, action.y));
        case 'drag_move':
          return await this.dragMove(action.x, action.y, action.release === true);

        case 'forward':
          return await this.settleAfter(
            () => this.evaluate('history.forward(); return true;'),
            true,
          );
        case 'reload':
          return await this.reload();
        case 'press':
          return await this.press(action.key, action.modifiers);
        case 'upload':
          if (!action.ref) return await this.upload(null, action.paths);
          break;
        case 'navigate':
          return await this.navigate(action.url);
        case 'back':
          return await this.settleAfter(() => this.evaluate('history.back(); return true;'), true);
        case 'wait':
          await sleep(action.ms);
          return { ok: true };
        case 'scroll': {
          const dy = Math.round(this.viewportHeight * 0.8) * (action.direction === 'down' ? 1 : -1);
          await this.send('Input.dispatchMouseEvent', {
            type: 'mouseWheel',
            x: this.viewportWidth / 2,
            y: this.viewportHeight / 2,
            deltaX: 0,
            deltaY: dy,
          });
          return await this.settleAfter(() => Promise.resolve());
        }
        default:
          break;
      }
      const node = this.nodeOf(action.ref);
      if (!node) return { ok: false, error: `unknown ref ${action.ref} (take a new snapshot)` };
      // A password, one-time-code or card field is never typed into, clicked or sent from here, even by a direct
      // browser.session.act (the user tab refuses the same; the task engine never offers one).
      const element = this.last?.elements.find((entry) => entry.ref === action.ref);
      if (element && isSecret(element))
        return {
          ok: false,
          error: 'secret-field: a password, code or card field; the person types it themselves',
        };
      switch (action.kind) {
        case 'click':
          return await this.settleAfter(() => this.click(node));
        case 'type': {
          const cleared = (await this.evaluate(focusAndClearScript(node))) as
            | { ok?: boolean; error?: string }
            | undefined;
          if (!cleared?.ok)
            return { ok: false, error: cleared?.error ?? 'could not focus the field' };
          await this.send('Input.insertText', { text: action.text });
          return { ok: true };
        }
        case 'select': {
          const done = (await this.evaluate(selectScript(node, action.value))) as
            | { ok?: boolean }
            | undefined;
          return done?.ok ? { ok: true } : { ok: false, error: 'option not selected' };
        }
        case 'submit': {
          const focused = (await this.evaluate(focusScript(node))) as { ok?: boolean } | undefined;
          if (!focused?.ok) return { ok: false, error: 'element-gone' };
          return await this.settleAfter(() => this.pressEnter());
        }
        case 'hover': {
          const point = (await this.evaluate(pointScript(node))) as
            | { ok: boolean; x?: number; y?: number; error?: string }
            | undefined;
          if (!point?.ok || point.x === undefined || point.y === undefined)
            return { ok: false, error: point?.error ?? 'element-gone' };
          return await this.settleAfter(() =>
            this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y }),
          );
        }
        case 'upload':
          return await this.upload(node, action.paths);
        case 'double_click':
        case 'right_click': {
          const at = await this.pointOf(node);
          const button = action.kind === 'right_click' ? 'right' : 'left';
          return await this.settleAfter(async () => {
            await this.mouse('mouseMoved', at);
            for (let count = 1; count <= (action.kind === 'double_click' ? 2 : 1); count += 1) {
              await this.mouse('mousePressed', at, { button, clickCount: count });
              await this.mouse('mouseReleased', at, { button, clickCount: count });
            }
          });
        }
        case 'drag':
          return await this.drag(node, action.to, action.hold === true);
        case 'set_value':
          return await this.setValue(node, action.value);
        default:
          break;
      }
      return { ok: false, error: 'unknown-action' };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  private async click(node: string): Promise<void> {
    const point = (await this.evaluate(pointScript(node))) as
      | { ok: boolean; x?: number; y?: number; hit?: boolean; error?: string }
      | undefined;
    if (!point?.ok || point.x === undefined || point.y === undefined) {
      throw new Error(point?.error ?? 'element-gone');
    }
    this.lastPointer = { x: point.x, y: point.y, at: Date.now() };
    if (!point.hit) {
      // Something covers the element: click it in the page instead of clicking the cover.
      const done = (await this.evaluate(jsClickScript(node))) as { ok?: boolean } | undefined;
      if (!done?.ok) throw new Error('element-gone');
      return;
    }
    const at = { x: point.x, y: point.y };
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...at });
    await this.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      ...at,
      button: 'left',
      clickCount: 1,
    });
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      ...at,
      button: 'left',
      clickCount: 1,
    });
  }

  /** One CDP mouse event at a viewport point (never the person's cursor); the live panel draws its pointer there. */
  private async mouse(
    type: 'mouseMoved' | 'mousePressed' | 'mouseReleased',
    at: { x: number; y: number },
    extra: { button?: 'left' | 'right'; buttons?: number; clickCount?: number } = {},
  ): Promise<void> {
    await this.send('Input.dispatchMouseEvent', { type, x: at.x, y: at.y, ...extra });
    this.lastPointer = { x: at.x, y: at.y, at: Date.now() };
  }

  /** The element's centre, scrolled into view first when it is outside the viewport. */
  private async pointOf(node: string): Promise<{ x: number; y: number }> {
    const point = (await this.evaluate(pointScript(node))) as
      | { ok: boolean; x?: number; y?: number; error?: string }
      | undefined;
    if (!point?.ok || point.x === undefined || point.y === undefined)
      throw new Error(point?.error ?? 'element-gone');
    return { x: point.x, y: point.y };
  }

  private async clickAt(x: number, y: number): Promise<void> {
    if (!(x >= 0 && y >= 0 && x <= this.viewportWidth && y <= this.viewportHeight))
      throw new Error(
        `point-outside: (${String(Math.round(x))}, ${String(Math.round(y))}) is outside the viewport`,
      );
    const at = { x, y };
    await this.mouse('mouseMoved', at);
    await this.mouse('mousePressed', at, { button: 'left', buttons: 1, clickCount: 1 });
    await this.mouse('mouseReleased', at, { button: 'left', buttons: 0, clickCount: 1 });
  }

  /** Moves with the button held, in small steps (an HTML drag that Chrome intercepted moves as drag events). */
  private async moveHeld(
    from: { x: number; y: number },
    to: { x: number; y: number },
    steps: number,
  ): Promise<void> {
    for (let index = 1; index <= steps; index += 1) {
      const at = {
        x: from.x + ((to.x - from.x) * index) / steps,
        y: from.y + ((to.y - from.y) * index) / steps,
      };
      if (this.held?.data)
        await this.send('Input.dispatchDragEvent', {
          type: 'dragOver',
          ...at,
          data: this.held.data,
        });
      else await this.mouse('mouseMoved', at, { button: 'left', buttons: 1 });
      if (this.held) this.held = { ...this.held, ...at };
      await sleep(DRAG_STEP_MS);
    }
  }

  /**
   * Press on the element, move to `to` with the button down, release (or keep holding: `hold`). An HTML drag
   * (draggable, dragstart) is intercepted (Input.setInterceptDrags) and finished with drag events, since a page never
   * gets a native drag from synthetic mouse moves.
   */
  private async drag(
    node: string,
    to: { readonly ref: string } | { readonly x: number; readonly y: number },
    hold: boolean,
  ): Promise<ActOutcome> {
    const from = await this.pointOf(node);
    let target: { x: number; y: number };
    if ('ref' in to) {
      const toNode = this.nodeOf(to.ref);
      if (!toNode) return { ok: false, error: `unknown ref ${to.ref} (take a new snapshot)` };
      const rect = (await this.evaluate(rectScript(toNode))) as
        | { ok: boolean; x?: number; y?: number; error?: string }
        | undefined;
      if (!rect?.ok || rect.x === undefined || rect.y === undefined)
        return { ok: false, error: rect?.error ?? 'element-gone' };
      target = { x: rect.x, y: rect.y };
    } else target = { x: to.x, y: to.y };
    if (
      !(
        target.x >= 0 &&
        target.y >= 0 &&
        target.x <= this.viewportWidth &&
        target.y <= this.viewportHeight
      )
    )
      return { ok: false, error: 'point-outside: the drop point is outside the viewport' };
    const began = Date.now();
    const navigations = this.navigations;
    const moves = this.pageMoves;
    await this.send('Input.setInterceptDrags', { enabled: true }).catch(() => undefined);
    const intercepted = this.cdp.waitForEvent(
      (event) => event.sessionId === this.sessionId && event.method === 'Input.dragIntercepted',
      DRAG_STEPS * DRAG_STEP_MS + 400,
    );
    try {
      await this.mouse('mouseMoved', from);
      await this.mouse('mousePressed', from, { button: 'left', buttons: 1, clickCount: 1 });
      this.held = { ...from };
      // A first short move starts the page's drag (or Chrome's HTML drag, intercepted below).
      const nudge = {
        x: from.x + Math.sign(target.x - from.x || 1) * 6,
        y: from.y + Math.sign(target.y - from.y) * 6,
      };
      await this.moveHeld(from, nudge, 2);
      const drag = await Promise.race([intercepted.promise, sleep(30).then(() => null)]);
      if (drag) {
        this.held = { ...this.held, data: drag.params['data'] as Record<string, unknown> };
        await this.send('Input.dispatchDragEvent', {
          type: 'dragEnter',
          ...nudge,
          data: this.held.data,
        });
      } else intercepted.cancel();
      await this.moveHeld(nudge, target, DRAG_STEPS);
    } catch (error) {
      await this.releaseHeld().catch(() => undefined);
      throw error;
    } finally {
      await this.send('Input.setInterceptDrags', { enabled: false }).catch(() => undefined);
    }
    if (hold) return { ok: true };
    await this.releaseHeld();
    return this.settle(began, navigations, moves);
  }

  /** Lets go of a held drag where it is (a drop for an intercepted HTML drag; a cancel when `cancel`). */
  private async releaseHeld(cancel = false): Promise<void> {
    const held = this.held;
    if (!held) return;
    this.held = null;
    const at = { x: held.x, y: held.y };
    if (held.data)
      await this.send('Input.dispatchDragEvent', {
        type: cancel ? 'dragCancel' : 'drop',
        ...at,
        data: held.data,
      });
    await this.mouse('mouseReleased', at, { button: 'left', buttons: 0, clickCount: 1 });
  }

  /** A drag nobody finished (a cancelled task, a session caller that walked away) is cancelled, never left held. */
  async release(): Promise<void> {
    if (!this.held || this.closed) {
      this.held = null;
      return;
    }
    await this.releaseHeld(true).catch(() => {
      this.held = null;
    });
  }

  private async dragMove(x: number, y: number, release: boolean): Promise<ActOutcome> {
    const held = this.held;
    if (!held) return { ok: false, error: 'no-drag: no drag holds the mouse button' };
    const to = {
      x: Math.min(Math.max(x, 0), this.viewportWidth),
      y: Math.min(Math.max(y, 0), this.viewportHeight),
    };
    const began = Date.now();
    const navigations = this.navigations;
    const moves = this.pageMoves;
    const steps = Math.max(
      2,
      Math.min(DRAG_STEPS, Math.ceil(Math.hypot(to.x - held.x, to.y - held.y) / 20)),
    );
    await this.moveHeld({ x: held.x, y: held.y }, to, steps);
    if (!release) {
      await this.domQuiet();
      return { ok: true };
    }
    await this.releaseHeld();
    return this.settle(began, navigations, moves);
  }

  /**
   * A slider set as a person would with the keyboard: focus it, then the arrow keys until it reads the value. A range
   * input far from the value is first clicked near the value's spot on its track, so the keys only finish the job.
   */
  private async setValue(node: string, value: number): Promise<ActOutcome> {
    const info = (await this.evaluate(sliderScript(node))) as
      | {
          ok: boolean;
          error?: string;
          native?: boolean;
          min: number;
          max: number;
          step: number;
          now: number;
          box: [number, number, number, number];
        }
      | undefined;
    if (!info?.ok) return { ok: false, error: info?.error ?? 'element-gone' };
    if (!Number.isFinite(value)) return { ok: false, error: 'bad-value: not a number' };
    const target = Math.min(Math.max(value, info.min), info.max);
    const span = info.max - info.min;
    const tolerance = info.step > 0 ? info.step / 2 : span / 1000;
    const began = Date.now();
    const navigations = this.navigations;
    const moves = this.pageMoves;
    await this.pointOf(node);
    const read = async (): Promise<number> => {
      const now = await this.evaluate(sliderValueScript(node));
      return typeof now === 'number' ? now : Number.NaN;
    };
    let now = info.now;
    if (info.native && span > 0 && info.step > 0 && Math.abs(target - now) / info.step > 20) {
      const box =
        (
          (await this.evaluate(rectScript(node))) as
            | { box?: [number, number, number, number] }
            | undefined
        )?.box ?? info.box;
      const track = Math.max(box[2] - RANGE_THUMB, 1);
      const at = {
        x: box[0] + RANGE_THUMB / 2 + ((target - info.min) / span) * track,
        y: box[1] + box[3] / 2,
      };
      await this.mouse('mouseMoved', at);
      await this.mouse('mousePressed', at, { button: 'left', buttons: 1, clickCount: 1 });
      await this.mouse('mouseReleased', at, { button: 'left', buttons: 0, clickCount: 1 });
      now = await read();
    }
    const focused = (await this.evaluate(focusScript(node))) as { ok?: boolean } | undefined;
    if (!focused?.ok) return { ok: false, error: 'element-gone' };
    let previousGap = Number.POSITIVE_INFINITY;
    for (let presses = 0; presses < SLIDER_KEYS_MAX; presses += 1) {
      if (!Number.isFinite(now)) break;
      const gap = target - now;
      if (Math.abs(gap) <= tolerance) break;
      // Passed the value (a slider whose step is unknown): stop at whichever side is closer.
      if (Math.sign(gap) !== Math.sign(previousGap) && Number.isFinite(previousGap)) {
        if (Math.abs(previousGap) < Math.abs(gap))
          await this.press(gap > 0 ? 'ArrowRight' : 'ArrowLeft', []);
        break;
      }
      previousGap = gap;
      await this.press(gap > 0 ? 'ArrowRight' : 'ArrowLeft', []);
      const next = await read();
      if (next === now) break; // the keys do not move it
      now = next;
    }
    now = await read();
    const settled = await this.settle(began, navigations, moves);
    const close = Number.isFinite(now) && Math.abs(now - target) <= Math.max(tolerance, span / 100);
    return close
      ? settled
      : {
          ok: false,
          error: `slider-not-set: it reads ${String(now)} after the keys, not ${String(target)}`,
        };
  }

  private async press(
    key: PressKey | PressChar,
    modifiers: readonly Modifier[],
  ): Promise<ActOutcome> {
    // A key that edits text never reaches a focused password, code or card field.
    if (editsText(key) && (await this.evaluate(FOCUSED_SECRET_SCRIPT)) === true)
      return {
        ok: false,
        error:
          'secret-field: a password, code or card field has focus; the person types it themselves',
      };
    const event = isPressChar(key) ? charEvent(key) : KEY_EVENTS[key];
    const bits = modifiers.reduce((sum, modifier) => sum | MODIFIER_BITS[modifier], 0);
    const base = {
      key: event.key,
      code: event.code,
      windowsVirtualKeyCode: event.vk,
      nativeVirtualKeyCode: event.vk,
      modifiers: bits,
    };
    const run = async (): Promise<void> => {
      // Text is sent only without Control/Meta/Alt, so a shortcut never types a character.
      const text = event.text !== undefined && (bits & 7) === 0 ? { text: event.text } : {};
      // Like Puppeteer: a key without text is a rawKeyDown, or Chrome runs no editing command (Backspace, Delete).
      await this.send('Input.dispatchKeyEvent', {
        type: 'text' in text ? 'keyDown' : 'rawKeyDown',
        ...base,
        ...text,
      });
      await this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
    };
    if (key === 'Enter') return this.settleAfter(run);
    await run();
    return { ok: true };
  }

  /** The page being opened, once it has loaded or was read to its end READ_GRACE_MS ago. */
  private arrival(): { readonly promise: Promise<unknown>; readonly cancel: () => void } {
    const once = (method: string): ReturnType<CdpConnection['waitForEvent']> =>
      this.cdp.waitForEvent(
        (event) => event.sessionId === this.sessionId && event.method === method,
        NAVIGATION_TIMEOUT_MS,
      );
    const loaded = once('Page.loadEventFired');
    const read = once('Page.domContentEventFired');
    const cancel = (): void => {
      loaded.cancel();
      read.cancel();
    };
    const promise = Promise.race([
      loaded.promise,
      read.promise.then(() => sleep(READ_GRACE_MS)),
    ]).finally(cancel);
    return { promise, cancel };
  }

  private async reload(): Promise<ActOutcome> {
    const loaded = this.arrival();
    await this.send('Page.reload', {});
    await loaded.promise;
    await this.domQuiet();
    return { ok: true, navigated: true };
  }

  /**
   * Sets files on a file input. With a ref: the element is clicked with Chrome's file chooser intercepted, so whatever
   * input it opens gets the files and no native dialog appears. Without one: the page's only file input.
   */
  private async upload(node: string | null, paths: readonly string[]): Promise<ActOutcome> {
    const files = await checkUploadPaths(paths);
    if (typeof files === 'string') return { ok: false, error: files };
    if (node === null) {
      const found = await this.send('Runtime.evaluate', {
        expression: FILE_INPUTS_EXPRESSION,
        returnByValue: false,
      });
      const arrayId = (found['result'] as { objectId?: string } | undefined)?.objectId;
      if (!arrayId) return { ok: false, error: 'no-file-input: the page has no file input' };
      const props = await this.send('Runtime.getProperties', {
        objectId: arrayId,
        ownProperties: true,
      });
      const inputs = (
        (props['result'] as { name: string; value?: { objectId?: string } }[] | undefined) ?? []
      )
        .filter((prop) => /^\d+$/.test(prop.name))
        .map((prop) => prop.value?.objectId)
        .filter((id): id is string => typeof id === 'string');
      await this.send('Runtime.releaseObject', { objectId: arrayId }).catch(() => undefined);
      if (inputs.length !== 1)
        return {
          ok: false,
          error: inputs.length
            ? `ambiguous-file-input: the page has ${String(inputs.length)} file inputs; pass the ref of the upload button`
            : 'no-file-input: the page has no file input',
        };
      await this.send('DOM.setFileInputFiles', { files, objectId: inputs[0] });
      return { ok: true };
    }
    await this.send('Page.setInterceptFileChooserDialog', { enabled: true });
    try {
      const chooser = this.cdp.waitForEvent(
        (event) => event.sessionId === this.sessionId && event.method === 'Page.fileChooserOpened',
        3_000,
      );
      await this.click(node);
      const opened = await chooser.promise;
      if (!opened)
        return {
          ok: false,
          error: 'no-file-chooser: clicking that element opened no file chooser',
        };
      if (opened.params['mode'] === 'selectSingle' && files.length > 1)
        return { ok: false, error: 'single-file: this input takes one file' };
      const backendNodeId = opened.params['backendNodeId'];
      if (typeof backendNodeId !== 'number')
        return { ok: false, error: 'no-file-chooser: no input reported' };
      await this.send('DOM.setFileInputFiles', { files, backendNodeId });
      return { ok: true };
    } finally {
      await this.send('Page.setInterceptFileChooserDialog', { enabled: false }).catch(
        () => undefined,
      );
    }
  }

  private async pressEnter(): Promise<void> {
    const key = {
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
    };
    await this.send('Input.dispatchKeyEvent', { type: 'keyDown', ...key, text: '\r' });
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key });
  }

  private async navigate(url: string): Promise<ActOutcome> {
    const loaded = this.arrival();
    const answer = await this.send('Page.navigate', { url }, NAVIGATION_TIMEOUT_MS);
    if (typeof answer['errorText'] === 'string' && answer['errorText']) {
      loaded.cancel();
      return { ok: false, error: `navigation failed: ${answer['errorText']}` };
    }
    await loaded.promise;
    await this.domQuiet();
    return { ok: true, navigated: true };
  }

  /** Runs an action, then waits for what it set off to settle (see settle). */
  private async settleAfter(
    run: () => Promise<unknown>,
    expectNavigation = false,
  ): Promise<ActOutcome> {
    const began = Date.now();
    const navigations = this.navigations;
    const moves = this.pageMoves;
    await run();
    return this.settle(began, navigations, moves, expectNavigation);
  }

  screenshot(options: ScreenshotOptions = {}): Promise<Shot> {
    return this.surface(() => this.capture(options));
  }

  private async capture(options: ScreenshotOptions): Promise<Shot> {
    const format = options.format ?? 'png';
    const marks = options.marks?.filter((element) => !element.offscreen) ?? [];
    if (options.grid) {
      this.marking += 1;
      try {
        await this.evaluate(drawGridScript(options.grid));
        const metrics = await this.send('Page.getLayoutMetrics');
        const view = metrics['cssVisualViewport'] as { pageX: number; pageY: number } | undefined;
        const grid = options.grid;
        const shot = await this.send('Page.captureScreenshot', {
          format: 'jpeg',
          quality: options.quality ?? 80,
          clip: {
            x: (view?.pageX ?? 0) + grid.x,
            y: (view?.pageY ?? 0) + grid.y,
            width: grid.w,
            height: grid.h,
            scale: (options.width ?? 768) / Math.max(grid.w, grid.h) / this.panelScale,
          },
        });
        return { data: String(shot['data']), mimeType: 'image/jpeg' };
      } finally {
        await this.evaluate(REMOVE_MARKS_SCRIPT).catch(() => undefined);
        this.marking -= 1;
        this.marksUntil = Date.now() + MARKS_GRACE_MS;
      }
    }
    const marked = marks.length > 0 || options.pointer !== undefined;
    if (marked) {
      // The live view holds its frames back while the marks are on the page: they are for the decision, not the person.
      this.marking += 1;
      await this.evaluate(
        options.pointer
          ? drawPointerScript(options.pointer)
          : drawMarksScript(marks.map((element) => ({ node: element.node, ref: element.ref }))),
      );
    }
    try {
      let clip: Record<string, number> | undefined;
      if (options.fullPage) {
        const metrics = await this.send('Page.getLayoutMetrics');
        const size = metrics['cssContentSize'] as { width: number; height: number } | undefined;
        if (size)
          clip = {
            x: 0,
            y: 0,
            width: Math.ceil(size.width),
            height: Math.min(Math.ceil(size.height), CAPTURE_MAX_CSS),
            scale: 1,
          };
      } else if (options.clip) {
        clip = {
          x: options.clip.x,
          y: options.clip.y,
          width: options.clip.width,
          height: Math.min(options.clip.height, CAPTURE_MAX_CSS),
          scale: 1,
        };
      } else if (options.width) {
        const metrics = await this.send('Page.getLayoutMetrics');
        const view = metrics['cssVisualViewport'] as
          | { pageX: number; pageY: number; clientWidth: number; clientHeight: number }
          | undefined;
        if (view && view.clientWidth > options.width)
          clip = {
            x: view.pageX,
            y: view.pageY,
            width: view.clientWidth,
            height: view.clientHeight,
            scale: options.width / view.clientWidth,
          };
      }
      if (this.panelScale !== 1) {
        // The live panel doubled the page's pixels: a screenshot keeps the size it has when nobody watches.
        if (!clip) {
          const metrics = await this.send('Page.getLayoutMetrics');
          const view = metrics['cssVisualViewport'] as
            | { pageX: number; pageY: number; clientWidth: number; clientHeight: number }
            | undefined;
          if (view)
            clip = {
              x: view.pageX,
              y: view.pageY,
              width: view.clientWidth,
              height: view.clientHeight,
              scale: 1,
            };
        }
        if (clip) clip['scale'] = (clip['scale'] ?? 1) / this.panelScale;
      }
      const shot = await this.send('Page.captureScreenshot', {
        format,
        ...(format === 'jpeg' ? { quality: options.quality ?? 70 } : {}),
        ...(clip
          ? { clip, ...(options.fullPage || options.clip ? { captureBeyondViewport: true } : {}) }
          : {}),
      });
      return {
        data: String(shot['data']),
        mimeType: format === 'jpeg' ? 'image/jpeg' : 'image/png',
      };
    } finally {
      if (marked) {
        await this.evaluate(REMOVE_MARKS_SCRIPT).catch(() => undefined);
        this.marking -= 1;
        this.marksUntil = Date.now() + MARKS_GRACE_MS;
      }
    }
  }

  /** True while the decision marks are (or just were) on the page. */
  private marksOn(): boolean {
    return this.marking > 0 || Date.now() < this.marksUntil;
  }

  /**
   * The page as it rests, at its own device pixels, for the live panel to sharpen its picture once frames stop. A PNG
   * while it stays small (text stays crisp), else a high-quality JPEG. Null while the decision marks are on the page,
   * a dialog is open, the tab is closed, the picture is too large or Chrome did not answer in time.
   */
  still(): Promise<Still | null> {
    return this.surface(() => this.captureStill());
  }

  private async captureStill(): Promise<Still | null> {
    if (this.closed || this.dialog || this.marksOn()) return null;
    const grab = async (format: 'png' | 'jpeg'): Promise<string> => {
      const shot = await this.send(
        'Page.captureScreenshot',
        { format, ...(format === 'jpeg' ? { quality: 92 } : { optimizeForSpeed: true }) },
        STILL_TIMEOUT_MS,
      ).catch(() => null);
      const data = shot?.['data'];
      return typeof data === 'string' ? data : '';
    };
    let mimeType: Still['mimeType'] = 'image/png';
    let data = await grab('png');
    if (data.length > STILL_PNG_MAX_CHARS) {
      mimeType = 'image/jpeg';
      data = await grab('jpeg');
    }
    if (!data || data.length > STILL_MAX_CHARS || this.marksOn()) return null;
    const scale = this.pinned ? this.callerScale : this.panelScale;
    return {
      data,
      mimeType,
      width: Math.round(this.viewportWidth * scale),
      height: Math.round(this.viewportHeight * scale),
      pageWidth: this.viewportWidth,
      pageHeight: this.viewportHeight,
    };
  }

  async fullText(): Promise<string> {
    const text = await this.evaluate(FULL_TEXT_SCRIPT);
    return typeof text === 'string' ? text : '';
  }

  /** Address and title for the live panel's bar; one small evaluate, refused (thrown) while a dialog is open. */
  async location(): Promise<PageLocation> {
    const value = (await this.evaluate(
      'return [String(location.href), String(document.title), document.readyState !== "complete"];',
    )) as [string, string, boolean] | undefined;
    const history = await this.send('Page.getNavigationHistory').catch(() => null);
    const index = history?.['currentIndex'];
    const entries = history?.['entries'];
    return {
      url: String(value?.[0] ?? '').slice(0, 2_000),
      title: String(value?.[1] ?? '').slice(0, 300),
      loading: value?.[2] === true,
      ...(typeof index === 'number' && Array.isArray(entries)
        ? {
            // The blank page every tab starts on is nowhere to go back to.
            canGoBack: (entries as { url?: unknown }[])
              .slice(0, index)
              .some((entry) => entry.url !== 'about:blank'),
            canGoForward: index < entries.length - 1,
          }
        : {}),
    };
  }

  /**
   * A person's input from the live panel, in page CSS pixels (src/watch/watches.ts maps and rate-limits it, and
   * refuses it while a task drives the tab). Real Input events, like browser.session.act. Text and keys never reach a
   * focused password, code or card field: the same FOCUSED_SECRET_SCRIPT check the session's press uses.
   */
  async panelInput(input: PanelInput): Promise<ActOutcome> {
    if (this.dialog)
      return { ok: false, error: new DialogOpen(this.dialog).message, dialog: this.dialog };
    try {
      const raced = await this.raceDialog(() => this.performPanelInput(input));
      return 'dialog' in raced ? { ok: true, dialog: raced.dialog } : raced.value;
    } catch (error) {
      if (error instanceof DialogOpen)
        return { ok: false, error: error.message, dialog: error.dialog };
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  /** A mouse event from the mouse model (src/hands): CDP Input, so the person's cursor stays where it is. */
  async pointerInput(event: PointerEvent): Promise<void> {
    const at = { x: event.x, y: event.y };
    const type =
      event.type === 'move'
        ? 'mouseMoved'
        : event.type === 'down'
          ? 'mousePressed'
          : event.type === 'up'
            ? 'mouseReleased'
            : 'mouseWheel';
    await this.send('Input.dispatchMouseEvent', {
      type,
      ...at,
      button: event.button,
      buttons: event.buttons,
      clickCount: event.clickCount,
      ...(type === 'mouseWheel' ? { deltaX: 0, deltaY: event.deltaY } : {}),
    });
  }

  private async performPanelInput(input: PanelInput): Promise<ActOutcome> {
    switch (input.kind) {
      case 'click': {
        const at = { x: input.x, y: input.y };
        return this.settleAfter(async () => {
          await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...at });
          for (let count = 1; count <= input.clickCount; count += 1) {
            await this.send('Input.dispatchMouseEvent', {
              type: 'mousePressed',
              ...at,
              button: 'left',
              buttons: 1,
              clickCount: count,
            });
            await this.send('Input.dispatchMouseEvent', {
              type: 'mouseReleased',
              ...at,
              button: 'left',
              buttons: 0,
              clickCount: count,
            });
          }
        });
      }
      case 'wheel':
        await this.send('Input.dispatchMouseEvent', {
          type: 'mouseWheel',
          x: input.x,
          y: input.y,
          deltaX: input.deltaX,
          deltaY: input.deltaY,
        });
        return { ok: true };
      case 'key':
        return this.press(input.key, input.modifiers);
      case 'text':
        if ((await this.evaluate(FOCUSED_SECRET_SCRIPT)) === true)
          return {
            ok: false,
            error:
              'secret-field: a password, code or card field has focus; the person types it themselves',
          };
        await this.send('Input.insertText', { text: input.text });
        return { ok: true };
      default:
        return { ok: false, error: 'unknown-action' };
    }
  }

  /** Live JPEG frames over the same CDP pipe; Chrome screencasts only while at least one handle is open. */
  async screencast(
    opts: ScreencastOptions,
    onFrame: (jpegBase64: string, meta: ScreencastFrameMeta) => void,
  ): Promise<ScreencastHandle> {
    if (this.isClosed) throw new Error('BROWSER_SCREENCAST_FAILED: the tab is closed');
    this.hub ??= new ScreencastHub(this.cdp, this.sessionId, () => this.marksOn());
    return this.hub.subscribe(opts, onFrame);
  }

  /** True while Chrome is screencasting this tab (tests check it ends with the last consumer). */
  get screencasting(): boolean {
    return this.hub?.active ?? false;
  }

  async cookies(): Promise<readonly { readonly name: string; readonly domain: string }[]> {
    const answer = await this.send('Network.getCookies');
    return (answer['cookies'] as { name: string; domain: string }[] | undefined) ?? [];
  }

  async close(): Promise<void> {
    if (this.closed) return;
    await this.release();
    this.closed = true;
    this.offEvents();
    clearTimeout(this.readTimer);
    this.dialogWaiters.clear();
    await this.hub?.dispose();
    if (this.cdp.closed) return;
    await this.cdp
      .send('Target.closeTarget', { targetId: this.targetId }, undefined, 5_000)
      .catch(() => undefined);
    if (this.browserContextId) {
      await this.cdp
        .send(
          'Target.disposeBrowserContext',
          { browserContextId: this.browserContextId },
          undefined,
          5_000,
        )
        .catch(() => undefined);
    }
  }
}

/** Absolute paths of existing regular files within the limits, or the reason they are refused. */
export async function checkUploadPaths(paths: readonly string[]): Promise<string[] | string> {
  if (paths.length === 0) return 'upload-refused: no file given';
  if (paths.length > UPLOAD_MAX_FILES)
    return `upload-refused: at most ${String(UPLOAD_MAX_FILES)} files at once`;
  for (const file of paths) {
    if (!path.isAbsolute(file)) return `upload-refused: ${file} is not an absolute path`;
    const info = await stat(file).catch(() => null);
    if (!info?.isFile()) return `upload-refused: ${file} is not a readable file`;
    if (info.size > UPLOAD_MAX_BYTES) return `upload-refused: ${file} is larger than 100 MB`;
  }
  return [...paths];
}
