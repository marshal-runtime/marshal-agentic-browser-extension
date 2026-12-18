/**
 * The one seam every backend sits behind, evolved from automation-extension's `PerceptionAdapter`
 * (packages/automation-extension/src/adapter.ts): a target produces the same `Snapshot` shape and takes the same
 * `TargetAction`, whatever it is. This slice ships one backend (`managed`: a Chrome this extension starts). The
 * planned ones plug in here unchanged:
 *   - `user`: the person's own Chrome through the Marley Chrome extension (chrome.debugger speaks the same CDP
 *     commands as ManagedTab, so it can reuse page/scripts.ts as is);
 *   - `app`: a native macOS app through automation-extension's AxAdapter / HybridAdapter (src/native), whose
 *     snapshots already carry the same RawSnapshotAction rows.
 */

export type BackendKind = 'managed' | 'user' | 'app';
export type ManagedProfile = 'agent' | 'visitor' | 'offline';

/** One interactive element, as every backend reports it. `ref` is stable within one snapshot only. */
export interface SnapshotElement {
  readonly ref: string;
  readonly role: string;
  readonly label: string;
  readonly tag: string;
  readonly type: string;
  readonly kind: 'click' | 'fill' | 'select' | 'submit';
  readonly value?: string;
  readonly href?: string;
  /** For a control inside a form: the absolute address the form sends to (its button's `formaction` wins). */
  readonly formAction?: string;
  readonly checked?: string;
  readonly secret?: boolean;
  readonly offscreen?: boolean;
  readonly where?: string;
  readonly near?: string;
  /** Viewport coordinates [x, y, w, h]. */
  readonly box?: readonly [number, number, number, number];
  /**
   * Mouse gestures the page listens for on this element, read from its event listeners (CDP
   * DOMDebugger.getEventListeners), its on* handlers, `draggable` and its cursor: a typed signal, never label words.
   */
  readonly gestures?: readonly Gesture[];
  /** A slider (a range input or role=slider): its bounds and value as numbers. */
  readonly range?: {
    readonly min: number;
    readonly max: number;
    readonly step: number;
    readonly now: number;
  };
  /** For `select`: the option values with their labels. */
  readonly options?: readonly { readonly value: string; readonly label: string }[];
  /** Backend-private address of the element (a DOM path for a page, an AX id for an app). */
  readonly node: string;
  /**
   * A TYPED signal from the backend that clicking (or submitting) this element is the owner's call, e.g. an app's
   * window control or the default button of a sheet. Never derived from label words.
   */
  readonly ownerSignal?: string;
}

export interface Snapshot {
  readonly url: string;
  readonly title: string;
  readonly text: string;
  readonly elements: readonly SnapshotElement[];
  readonly canScrollDown: boolean;
  readonly canScrollUp: boolean;
  readonly viewport: { readonly w: number; readonly h: number };
  readonly omitted: number;
  /**
   * The backend knows this state is complete and nothing is loading (an app with no window open), so the engine does
   * not ask whether the page is ready.
   */
  readonly ready?: boolean;
  /**
   * True when every control inside a form carries its `formAction` (the managed snapshot). A backend that cannot see
   * form targets (the user backend's bridge) leaves it unset, and the engine then treats a submit as going anywhere.
   */
  readonly formActionsKnown?: boolean;
}

/** What the page listens for on an element (SnapshotElement.gestures). */
export type Gesture = 'click' | 'dblclick' | 'contextmenu' | 'hover' | 'drag';

/** A point in the page's viewport, in CSS pixels. */
export interface ViewportPoint {
  readonly x: number;
  readonly y: number;
}

export type TargetAction =
  | { readonly kind: 'click'; readonly ref: string }
  | { readonly kind: 'type'; readonly ref: string; readonly text: string }
  | { readonly kind: 'select'; readonly ref: string; readonly value: string }
  | { readonly kind: 'submit'; readonly ref: string }
  | { readonly kind: 'scroll'; readonly direction: 'down' | 'up' }
  | { readonly kind: 'navigate'; readonly url: string }
  | { readonly kind: 'back' }
  | { readonly kind: 'wait'; readonly ms: number }
  // Session-only kinds: a caller driving step by step (browser.session.act) may use them; the task engine never offers
  // them. A backend that cannot do one answers `unsupported` (never a silent substitute).
  | { readonly kind: 'forward' }
  | { readonly kind: 'reload' }
  | { readonly kind: 'hover'; readonly ref: string }
  | {
      readonly kind: 'press';
      readonly key: PressKey | PressChar;
      readonly modifiers: readonly Modifier[];
    }
  | { readonly kind: 'upload'; readonly ref: string; readonly paths: readonly string[] }
  // Mouse gestures with real (CDP) mouse events, managed Chrome only; another backend answers `unsupported`.
  | { readonly kind: 'double_click'; readonly ref: string }
  | { readonly kind: 'right_click'; readonly ref: string }
  /** A left click at a point in the viewport (a spot in a canvas or picture that has no element of its own). */
  | { readonly kind: 'click_at'; readonly x: number; readonly y: number }
  /**
   * Presses on the element, moves with the button held to `to` (an element's centre or a viewport point) and releases.
   * `hold`: the button stays down at `to`; finish with `drag_move` (release true). Nothing else runs while it is held.
   */
  | {
      readonly kind: 'drag';
      readonly ref: string;
      readonly to: { readonly ref: string } | ViewportPoint;
      readonly hold?: boolean;
    }
  /** Moves a held drag (see `drag` with hold) to a viewport point; `release` lets the button go there. */
  | {
      readonly kind: 'drag_move';
      readonly x: number;
      readonly y: number;
      readonly release?: boolean;
    }
  /** Sets a slider (range input or role=slider) to a value with its own keys, as a person would. */
  | { readonly kind: 'set_value'; readonly ref: string; readonly value: number };

/** The action kinds that are mouse gestures (managed Chrome only). */
export const GESTURE_KINDS: ReadonlySet<TargetAction['kind']> = new Set([
  'double_click',
  'right_click',
  'click_at',
  'drag',
  'drag_move',
  'set_value',
]);

/**
 * Named keys only. A printable character goes through `type` (which every backend checks against secret fields), so a
 * key press can never spell text into a password field or paste the clipboard (no Meta+V: V is not a named key).
 */
export const PRESS_KEYS = [
  'Enter',
  'Tab',
  'Escape',
  'Backspace',
  'Delete',
  'Space',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
  'PageUp',
  'PageDown',
] as const;
export type PressKey = (typeof PRESS_KEYS)[number];
/** Keys that change the text of a focused field: refused while a secret field has focus. */
export const EDITING_KEYS: ReadonlySet<PressKey> = new Set(['Backspace', 'Delete', 'Space']);
/**
 * One printable character pressed as a single key: type-ahead in a closed <select> (the only way to pick an option in
 * the person's own Chrome on macOS, where a click or an arrow key opens the native menu) or a one-letter shortcut.
 * Sent with no modifier but Shift (so never Meta+V), and refused like an editing key while a secret field has focus.
 */
export type PressChar = string & { readonly __pressChar: true };
export const isPressChar = (key: string): key is PressChar => {
  const point = key.codePointAt(0);
  return point !== undefined && String.fromCodePoint(point) === key && /^\P{C}$/u.test(key);
};
/** Whether pressing `key` can put text into the focused field. */
export const editsText = (key: PressKey | PressChar): boolean =>
  isPressChar(key) || EDITING_KEYS.has(key);
export const MODIFIERS = ['Alt', 'Control', 'Meta', 'Shift'] as const;
export type Modifier = (typeof MODIFIERS)[number];

/** A session-only kind or operation the backend has no way to do. */
export const unsupportedOn = (backend: BackendKind, what: string): ActOutcome => ({
  ok: false,
  unsupported: true,
  error: `unsupported_on_backend: ${what} is not available on the ${backend} backend`,
});

export interface ActOutcome {
  readonly ok: boolean;
  readonly error?: string;
  /** True when the action started a navigation the target waited for. */
  readonly navigated?: boolean;
  /** The action could only be done with real keyboard/mouse input (or by bringing the app to the front), which was not allowed. */
  readonly needsRealInput?: boolean;
  /** The action used real keyboard/mouse input or brought the app to the front (allowed by the caller). */
  readonly realInput?: boolean;
  /** The backend cannot do this kind of action (`unsupported_on_backend`). */
  readonly unsupported?: boolean;
  /** A JavaScript dialog (alert, confirm, prompt, beforeunload) opened during the action and waits for an answer. */
  readonly dialog?: PageDialog;
}

export interface PageDialog {
  readonly type: string;
  readonly message: string;
  readonly defaultPrompt?: string;
  readonly url?: string;
}

/** One observed console message or network request (no headers, bodies or cookies). */
export type LogEntry =
  | {
      readonly kind: 'console';
      readonly at: number;
      readonly level: string;
      readonly text: string;
      readonly url?: string;
    }
  | {
      readonly kind: 'network';
      readonly at: number;
      readonly method: string;
      readonly url: string;
      readonly resourceType?: string;
      readonly status?: number;
      readonly failed?: string;
    };
export type LogKind = 'console' | 'network';

export interface ScreenshotOptions {
  /** Draw each listed element's ref as a numbered box on the image (the "marked screenshot"). */
  readonly marks?: readonly SnapshotElement[];
  readonly format?: 'png' | 'jpeg';
  readonly fullPage?: boolean;
  /** Scale the visible viewport down to at most this many pixels wide (ignored with fullPage). */
  readonly width?: number;
  /** JPEG quality, 0-100 (default 70). */
  readonly quality?: number;
  /**
   * A labelled grid drawn over a region of the viewport (CSS pixels), and only that region captured with its longer
   * side scaled to `width` (default 768): what the engine points with (engine/point.ts). Managed only.
   */
  readonly grid?: {
    readonly x: number;
    readonly y: number;
    readonly w: number;
    readonly h: number;
    readonly cols: number;
    readonly rows: number;
  };
  /**
   * Where the mouse is (viewport CSS pixels), drawn as a ring on the image: a held drag shows nothing at the pointer
   * in a headless screenshot, so the look that places it would not see where it is (engine/point.ts). Managed only.
   */
  readonly pointer?: ViewportPoint;
  /** A region of the page in CSS pixels, captured at scale 1 even beyond the viewport (managed only). */
  readonly clip?: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
}

/** Tallest page or clip a screenshot takes, in CSS pixels (real landing pages measured 16,942 and 20,771). */
export const CAPTURE_MAX_CSS = 30_000;

/** A device size for the page: CSS pixels, device pixel ratio, mobile layout and touch input. */
export interface Viewport {
  readonly width: number;
  readonly height: number;
  readonly deviceScaleFactor?: number;
  readonly mobile?: boolean;
  readonly touch?: boolean;
}
export const VIEWPORT_LIMITS = {
  minSide: 100,
  maxWidth: 5000,
  maxHeight: 10_000,
  maxScale: 4,
} as const;

/**
 * The image attached to every decision: a 768-wide JPEG at quality 70. Measured on real pages (marshal-sdk #174 bench):
 * p50 418 ms per step against 322 ms text-only and 660 ms for a 1280x800 PNG, and it caught a covering pop-up the
 * text missed. One constant, so the size is changed in one place.
 */
export const DECISION_SHOT = {
  format: 'jpeg',
  width: 768,
  quality: 70,
} as const satisfies ScreenshotOptions;

export interface Shot {
  readonly data: string;
  readonly mimeType: 'image/png' | 'image/jpeg';
}

export interface ScreencastOptions {
  readonly maxWidth: number;
  /** Frames fit inside maxWidth x maxHeight (aspect kept); unset: width only. */
  readonly maxHeight?: number;
  /** JPEG quality 0-100 (default 70). */
  readonly quality?: number;
  readonly everyNthFrame?: number;
}
export interface ScreencastFrameMeta {
  readonly ts: number;
  /** The frame's own pixel size. */
  readonly width: number;
  readonly height: number;
  /** The page's viewport in CSS pixels, when the backend knows it (to map a point on the frame to the page). */
  readonly pageWidth?: number;
  readonly pageHeight?: number;
}
export interface ScreencastHandle {
  stop(): Promise<void>;
}

/** What the live panel's toolbar shows: the address, the title, and what back / forward / the loading bar can do. */
export interface PageLocation {
  readonly url: string;
  readonly title: string;
  readonly loading?: boolean;
  readonly canGoBack?: boolean;
  readonly canGoForward?: boolean;
}

/**
 * The page sized to the live panel: its viewport in CSS pixels and its pixel ratio (2 on a high-density screen, 3 on a phone), so
 * the page reflows to the panel like a browser pane and its pixels land 1:1 on the panel's.
 */
export interface PanelFit {
  readonly width: number;
  readonly height: number;
  readonly deviceScaleFactor: 1 | 2 | 3;
}

/** One picture of the page as it rests, at the page's own device pixels (sharper than a screencast frame). */
export interface Still {
  readonly data: string;
  readonly mimeType: 'image/png' | 'image/jpeg';
  readonly width: number;
  readonly height: number;
  /** The page's viewport in CSS pixels. */
  readonly pageWidth: number;
  readonly pageHeight: number;
}

/** Where the automation last clicked, in the page's CSS pixels (the live panel draws its pointer there). */
export interface PointerMark {
  readonly x: number;
  readonly y: number;
  readonly at: number;
}

/**
 * Input from a person in the live panel, already in page CSS pixels (src/watch/watches.ts maps the panel's point).
 * Text is printable characters only; a named key goes through `key`. Both are refused while a secret field has focus.
 */
export type PanelInput =
  | { readonly kind: 'click'; readonly x: number; readonly y: number; readonly clickCount: 1 | 2 }
  | {
      readonly kind: 'wheel';
      readonly x: number;
      readonly y: number;
      readonly deltaX: number;
      readonly deltaY: number;
    }
  | { readonly kind: 'key'; readonly key: PressKey; readonly modifiers: readonly Modifier[] }
  | { readonly kind: 'text'; readonly text: string };

/**
 * One mouse event from the mouse model (src/hands), in page CSS pixels. `buttons` is the held-button mask after the event
 * (1 left, 2 right), `clickCount` counts a press within a double-click.
 */
export interface PointerEvent {
  readonly type: 'move' | 'down' | 'up' | 'wheel';
  readonly x: number;
  readonly y: number;
  readonly button: 'none' | 'left' | 'right';
  readonly buttons: number;
  readonly clickCount: number;
  readonly deltaY: number;
}

export interface Target {
  readonly backend: BackendKind;
  readonly description: string;
  snapshot(): Promise<Snapshot>;
  act(action: TargetAction): Promise<ActOutcome>;
  screenshot(options?: ScreenshotOptions): Promise<Shot>;
  /** All visible text, capped by the backend. */
  fullText(): Promise<string>;
  close(): Promise<void>;
  /**
   * Lets go of anything a caller left held (a drag holding the mouse button): an abandoned drag is cancelled, not
   * dropped. runTask calls it when a task starts and when it ends or is cancelled; close() does it too. Absent on a
   * backend that never holds.
   */
  release?(): Promise<void>;
  /**
   * A navigation to another document started after `snapshot` was taken (a late one, set off by an earlier action or
   * by the page itself): a decision made from that snapshot is stale. Absent on a backend that cannot tell.
   */
  changedSince?(snapshot: Snapshot): boolean;
  screencast?(
    opts: ScreencastOptions,
    onFrame: (jpegBase64: string, meta: ScreencastFrameMeta) => void,
  ): Promise<ScreencastHandle>;
  // Step-by-step operations (browser.session.*). Absent on a backend that cannot do them: the caller gets
  // `unsupported_on_backend`.
  /** The page's HTML (document.documentElement.outerHTML), capped by the backend. */
  html?(): Promise<string>;
  /** Runs a JavaScript expression in the page and returns its JSON value (a promise is awaited). */
  evaluateExpression?(expression: string, timeoutMs: number): Promise<unknown>;
  /** Starts collecting console messages and/or network requests from now on (observe only, nothing intercepted). */
  observe?(kinds: readonly LogKind[]): Promise<void>;
  /** The collected entries of the given kinds, oldest first; `clear` empties the buffer after reading. */
  log?(
    kinds: readonly LogKind[],
    clear: boolean,
  ): { entries: LogEntry[]; dropped: number; observing: LogKind[] };
  /** The dialog waiting for an answer, if any. */
  pendingDialog?(): PageDialog | null;
  answerDialog?(accept: boolean, promptText?: string): Promise<void>;
  /** Sets the page's device size (CSS width/height, pixel ratio, mobile layout, touch). */
  setViewport?(viewport: Viewport): Promise<void>;
  /** The page's address and title, read cheaply (the live panel's address bar). */
  location?(): Promise<PageLocation>;
  /**
   * Sizes the page to the live panel (null: back to the default size). False when the caller set the viewport itself
   * (browser.session.viewport, or open with a viewport): a size someone asked for is never changed by who watches.
   */
  fitToPanel?(fit: PanelFit | null): Promise<boolean>;
  /** The page as it rests, for the panel to sharpen its picture once frames stop; null when it cannot be taken now. */
  still?(): Promise<Still | null>;
  /** Where the automation last clicked. */
  readonly pointer?: PointerMark | null;
  /** The page's viewport as the tab holds it, and whether the caller set it. */
  viewport?(): { width: number; height: number; deviceScaleFactor: number; pinned: boolean };
  /** How many consumers the tab's screencast has now (a recording holds one). */
  readonly screencastConsumers?: number;
  /** Input from a person watching in the live panel (managed only; see PanelInput). */
  panelInput?(input: PanelInput): Promise<ActOutcome>;
  /** One raw mouse event from the mouse model (managed only): never moves the real cursor. */
  pointerInput?(event: PointerEvent): Promise<void>;
  /** True when the backend does the gesture kinds (GESTURE_KINDS) and `grid` screenshots: the engine offers them. */
  readonly gestures?: boolean;
}
