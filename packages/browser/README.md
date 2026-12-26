# @marshal/browser

One browser for every Marshal agent: a runtime extension that drives a real Chrome and answers a goal with data, text
or a screenshot. This is the first slice of the unified design. It has the `managed` backend (Chrome it starts itself),
the person's own Chrome (`user`, through the browser bridge) and native macOS apps (`app`, through Accessibility); the
live view and recording are seams, not code yet.

## Capabilities

| Capability                                                         | What it does                                                                                                                                                                                      |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `browser.status`                                                   | Backends and whether each is ready, the decide service, open sessions                                                                                                                             |
| `browser.task`                                                     | `{goal, on?, profile?, startUrl?, values?, want: {data?, text?, screenshot?}, bounds?: {maxSteps?, wallMs?}, allowedSites?, vision?, sessionId?, keepOpen?}` runs the step engine to a typed stop |
| `browser.ask`                                                      | `{url \| sessionId, questions}` answers named questions about one page in one decide call                                                                                                         |
| `browser.session.open / snapshot / act / screenshot / close`       | Direct control: open a tab, read `eN` refs, act on a ref, take a (marked) screenshot                                                                                                              |
| `browser.session.wait / read / evaluate / log / dialog / viewport` | Step-by-step driving: wait for text or an address, read text or HTML, run a script, console and network log, answer a dialog, set the device size (see below)                                     |

### Step-by-step operations

`browser.session.act` kinds: `click`, `submit`, `hover`, `type`, `select`, `scroll`, `navigate`, `back`, `forward`,
`reload`, `wait`, `press` (named keys only: Enter, Tab, Escape, Backspace, Delete, Space, arrows, Home/End, PageUp/Down,
with Alt/Control/Meta/Shift; text goes through `type`) and `upload` (absolute paths of regular files, at most 10 of
100 MB each; `ref` is the button that opens the file chooser, which is intercepted, or none for the page's only file
input). A kind or operation a backend cannot do answers `status: "unsupported_on_backend"`, never a substitute.

| Operation                                                                          | managed                                                                                                        | user (person's Chrome)                                                              | app         |
| ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | ----------- |
| `press`                                                                            | yes; Backspace/Delete/Space refused while a secret field has focus                                             | yes (`browserbridge.key`); those keys refused while the page shows any secret field | unsupported |
| `hover`, `upload`                                                                  | yes                                                                                                            | `hover` with an extension that offers gestures (below); `upload` unsupported        | unsupported |
| `forward`, `reload`                                                                | yes                                                                                                            | yes (`tabs.navigate`)                                                               | unsupported |
| `wait {text, textGone, urlIncludes, timeoutMs}`                                    | yes                                                                                                            | yes                                                                                 | yes         |
| `read {format: text}` / `{format: html}`                                           | both                                                                                                           | text only                                                                           | text only   |
| `evaluate {expression, timeoutMs}`                                                 | yes, own high-risk permission, result at most 500,000 characters                                               | never                                                                               | never       |
| `log {kinds, clear}`                                                               | console and network, observe only, no headers, bodies or cookies; off until `open {observe}` or the first call | unsupported                                                                         | unsupported |
| `dialog {accept?, promptText?}`                                                    | yes; an action that opens one returns it, page reads refuse until answered                                     | unsupported                                                                         | unsupported |
| `viewport {width, height, deviceScaleFactor?, mobile?, touch?}`, `open {viewport}` | yes                                                                                                            | never resized                                                                       | unsupported |
| `screenshot {format, quality, clip, fullPage}`                                     | all; full page or clip up to 30,000 CSS px high                                                                | format and quality; no clip                                                         | PNG         |

`browser.task` stops with one of `done`, `needs_input`, `needs_owner`, `blocked`, `low_confidence`, `budget` or
`decisions_unavailable`, with the trace (`{step, action, rung, ms, actMs, url, confidence, checks, note}`), stats and
screenshot artifacts. `stats.driver` says who chose the steps.

## Background tasks, live view and recording

Built and tested on the managed backend. A user-backend tab has the same `screencast` (from the user backend), so watch
and record run there too, but that path is not exercised by these tests.

- `browser.task` with `wait: false` returns `{taskId, status: "running"}` at once. `browser.task.get` reports its state,
  phase, `doing` (what it is doing now in plain words: `Clicking "Travel"`, `Typing into "Search"`, `Reading the page`;
  every trace step carries the same words as `say`) and newest trace step (and the full result once finished), `browser.task.list` lists running and recent tasks
  (kept 30 minutes), `browser.task.cancel` stops it before its next action (an in-flight decision is abandoned, an
  action already sent runs to its end), closes the tab it opened (even with `keepOpen`) and ends it as `cancelled`.
- `browser.watch({taskId | sessionId})` opens the extension's `watch` application in the side panel: the page live
  (the tab's `Page.startScreencast`, running only while the panel polls `browser.watch.frame`), what the task is doing
  in plain words (the engine's raw step, with refs, rung, timings and plan notes, behind a Details toggle) and a Stop
  button that calls `browser.task.cancel`. A task keeps its last picture in memory (the newest live frame a watch saw,
  else one 1280-wide JPEG taken before its tab closes, at most 400 KB), so a panel opened or re-mounted after the task
  ended shows that picture with the end status (`frame.final: true`); with neither, the task's final screenshot file. `open: false` returns the
  `ui.application.open` input instead; `browser.watch.close` ends a watch.
- The panel is a browser pane. A toolbar on top: back, forward and reload, an address field (a lock, the host
  emphasized; click it to type an address and press Enter), the page's size, a "fit" switch and a badge saying who
  drives the page (Live, Agent working, Your Chrome, App, Reconnecting, Ended). Below it only the page, edge to edge.
  While a task runs the page gets a thin glow, the automation's last click is drawn as a pointer, and a floating line
  says what it is doing in plain words, with Details and Stop; for a minute after a task ends in a watched session
  the line shows how it ended (`ended`).
- **The page follows the pane.** Each poll of `browser.watch.frame` carries `view`: the pane's picture area in device
  pixels, its `dpr`, `fit` and a `viewer` id. With `fit: true` the extension gives the tab that size
  (`Emulation.setDeviceMetricsOverride`; one device pixel per CSS pixel, two on a dense screen from ratio 1.5, three
  from 2.5; 320×240 up to 1920×1600 CSS pixels, a larger pane gets the largest page of its own shape), so the page is
  laid out for the pane like a browser window being resized, and nothing is letterboxed or cropped. The answer's
  `page` says what the tab has: `{width, height, deviceScaleFactor, fit, pinned}`. The page keeps its own size, and
  the panel draws it scaled to fit (never larger than its own pixels), when: the panel's fit switch is off; the caller
  set a size with `browser.session.viewport` (`pinned`; the panel never changes a size the caller set); something
  else reads the tab's frames (a recording, a second watch); or another panel already owns the size (one panel owns
  it while it polls; another takes over 2.5 s after it went quiet). The default 1280×800 is put back when the watch
  closes or nobody has polled for 15 s. A resize waits for an input already on its way. Screenshots and the decision
  image keep the pixel size they have when nobody watches (a 2x pane does not double them).
- The picture. Chrome's screencast sends at most one pixel per CSS pixel as a JPEG (quality 80, lowered in steps of 10
  down to 50 while a frame is over 400 KB). While the page moves (three frames within 400 ms) those frames are shown
  as they come. A page at rest is shown as a capture of its own device pixels instead (`frame.sharp`: a PNG up to
  about 1.2 MB, else a JPEG at quality 92, at most 2.1 MB), so text is crisp, also on a dense screen. A capture makes
  Chrome send one more frame (its echo); a frame during a capture or within 150 ms after it is not shown, the page is
  looked at once more instead, and identical bytes end it (a frame of another page size is never taken for an echo).
  A sharp picture at rest is looked at again every 5 s. No capture is taken while the decision marks are on the page
  (frames with the marks are not delivered either), while a dialog is open, under a recording, or by a small panel
  showing a larger page; one Chrome does not answer within 250 ms is given up and frames are shown again. The poll
  answer also carries `url`, `title`, `loading`, `canGoBack`, `canGoForward`, `pointer` (`{nx, ny, at}`, the
  automation's last click, for 6 s), `lastFrameAt`, `frameBytes`, `quality`, `interactive` and `viewOnly`.
- `browser.watch.input({watchId, event})` is how the person uses the page from the panel: `click` and `wheel` (points
  as fractions `nx`, `ny` of the frame, mapped to the page's CSS pixels by the extension), `key` (the same named keys
  as `press`), `text` (1 to 64 printable characters; pasted text is sent in such pieces), `back` / `forward` /
  `reload`, and `navigate` with the `url` typed in the address field. An address is http or https only: a bare
  host gets https, a loopback host http; words that are no address, other schemes, credentials in the address and
  link-local addresses (169.254.x.x, fe80::/10) are refused with `BROWSER_BAD_INPUT` and never sent to a search
  engine (that refusal is of the obvious, not a network boundary: the tab reaches what `browser.session.open`
  reaches). Only for a session on the managed backend that no task drives: a task's watch, a session a task is running
  in, the person's own Chrome (`user`) and an app (`app`) are view only (`status: "view_only"`, and the panel says
  why); text and editing keys are refused while a password, one-time-code or card field has focus
  (`status: "secret_field"`); more than 20 inputs a second are refused (`rate_limited`). The typed text is never logged
  or returned by the extension. Called from the panel, the host allows it as the application's declared action; an
  agent calling it directly gets the usual approval (risk medium, like `browser.session.act`).
- `want.video` on `browser.task`, or `browser.session.record.start / stop`, records the tab to an H.264 MP4 (at most
  10 fps, 15 minutes) with an ffmpeg found through `ffmpegPath`, `MARSHAL_BROWSER_FFMPEG`, the system's, or the one
  @marshal/hyperframes pins. Without one the call returns status `recorder_unavailable` before anything runs; a video
  is never silently missing. `browser.status` reports `recorder`.

## Who chooses the steps

Gemini Live does, through `live.drive.*` of @marshal/live (`src/engine/driver.ts`), on every backend. One Live session
lasts the task and opens beside the start navigation. It gets the goal and the page (the whole page's text, the
elements with their refs, and the marked screenshot where vision is allowed), answers with function calls, and every
function result is the page as it is afterwards. A call names an offer of the snapshot it was chosen from and runs
through the same guards as a decided action. A ref the drive sees names its page (`p3e12`), so a call that comes late
never lands on another element with the same number; and each call names the element beside its ref: when that is
another element's name, nothing is pressed. Several calls in one message run in order, each re-found on a fresh page
like a planned step; after one that fails, stops or opens another page the rest are answered "not done". `finish`
carries the answer and `want.data`; data that does not fit the schema is dropped and extracted as in rung 2 below.

The goal triage, the plan questions and the early extract are not asked then. The decision model is still asked which
saved script fits (only when the start page has one), whether an `on: "auto"` goal needs the person's login, and where
inside a picture to click or drop.

Nothing Gemini says ends the task as `done` by itself. When it calls `finish` with `done: true`, the decision model is
asked the `goal_met` question of the next section, on the whole page's text and the marked picture as they are after the
last action, and beside it (`claim_shown`) whether the page itself shows every fact of the answer and the data that came
with `finish`. Below 0.4 for the goal or 0.5 for the claim, `finish` is refused with the page and Gemini goes on; the
third refusal in a task ends it as `low_confidence` with reason `done_not_confirmed`. The same ending is given at once
when no decision model answers: `answer` is then only what Gemini said. Each field the data leaves empty is asked about by
name in the same request: when the page shows its value, `finish` is refused; a rightly empty field passes. Data that
does not fit the schema is extracted from the page beside the question.

These checks, and the extract, also get what the earlier pages of the task showed Gemini (`src/engine/shown.ts`), under a
heading of their own: a fact counts on the page that showed it, a state only on the page as it is now. Each address keeps
its latest view, plus the part of every view before it that later changed. All of them share 20,000 characters, short
views whole and long ones cut, at most the 40 newest; the state and the trace say what was left out. What the very page
the task ends on no longer shows (a calculator since cleared, a list since filtered) is left out at first. When the end is
refused without it, one more request includes it, and it counts only when the goal does not ask for what the page shows
at the end (`asks for the end` in the trace). Only page text is kept: not the pictures, nor names that are only in the
element list.

Gemini often says its end in words instead of calling `finish`. The first such turn is put to `goal_met` too (0.75), with
the answer and `want.data` extracted from the page beside it. When the goal is met, what the extract returned is held
against the page with the same two checks (values and empty fields), one more request, and the task ends there. When the
goal is not met, the extract is not borne out, or nobody could say, Gemini is told to go on, and hands the result over
with `finish`. The trace has `goal_met` on every such step.

When @marshal/live is missing, cannot open a session or loses the line, the task goes on with the decision model from
the page as it is, and the trace has a `driver` line saying why. `driver: "decisions"` in the configuration turns
Gemini off. The next section is how a step works with the decision model.

## How a step works

1. **Rung 0 (code):** open `startUrl`, snapshot the page (elements get refs `e1..eN`), build the offered actions, take
   a JPEG with a numbered box on each offered element.
2. **Rung 1 (one decide call):** `marshal.models.decide` gets the page, the history, the value _names_ and the marked
   screenshot, and answers four questions at once: `next_action` (a choice over the offers), `goal_met`, `needs_owner`
   and `page_ready` (yes/no predicates). Wherever the page text, a label or the goal shows one of the caller's values
   (3 characters or more), the model reads `⟨value <name>⟩` instead; extracted data gets the value back. The
   screenshot still shows the page as it is.
3. **Gates in code:**
   - A page action below `minConfidence` (0.15), or `need_value` / `blocked` below 0.4, is re-decided once on a fresh
     snapshot; the retry acts only when it picks one of the first decision's two most likely page actions. `done` is
     taken when `goal_met` agrees (0.75, or 0.4 when the model itself picked `done`), or when it is picked twice at
     0.75 or more. A high `goal_met` alone ends the task only when the pick is `done`, `wait` or below the gate.
     A missing `next_action` is asked once more.
   - The task's home site is `startUrl`'s (or the first page's). Typing, choosing, sending a form and returning data
     happen only there (subdomains and `allowedSites` count); otherwise `needs_owner` / `left_site`. A public task
     that the page moves to a loopback, private, link-local or metadata address stops with `private_address`.
   - A form is checked by where it sends (the snapshot reports each control's `formAction`) before Enter in one of
     its fields or a click on its submit button: another site, or an OAuth / checkout / payment / install path, stops
     with `form_leaves_site`. The user backend cannot see form targets, so there a submit stops with
     `form_target_unknown` once a caller value is on the page.
   - A link that leaves the site, uses a non-page scheme (`mailto:`, `tel:`, an app link), or whose host or path is an
     OAuth, consent, checkout, payment, billing or install step, stops with `needs_owner`.
   - A secret field is never offered, and no backend types into one, `browser.session.act` included; typed text comes
     only from `values`; the same action on an unchanged page three times, three failed actions, the step bound and
     the wall clock all stop.
   - `browser.ask`, and `browser.task` without Gemini, check the decide capability before they open anything.
4. **Rung 2:** when the goal is met and `want.data` is a JSON schema, one decide call with that schema (and the
   screenshot) extracts the data. When it leaves fields empty, one more asks whether the page shows them: if it does, the
   extract is asked again, and blank a second time ends the task as `low_confidence` / `done_not_confirmed`. Values it
   did fill in are not checked against the page here.

Fewer and overlapping calls (`src/engine/plan.ts`, `values.ts`, `speculate.ts`, `triage.ts`):

- **Plans.** The same decide request also asks, for each element action X, "if the history now ended with X, which
  action comes right after it?" (`after_N`; on a page with more than 30 element actions only after its fields). Code
  chains the answers from `next_action` and takes the chained actions without a decision each, stopping at `look`, an
  answer below 0.6, an action it already has, or when the model says the rest may need the person
  (`plan_needs_owner`). Before every planned action it takes a fresh snapshot and re-decides instead when the address,
  the element structure or the planned element changed, or the fresh page no longer offers the action; each planned
  action runs through exactly the guards above, and a cancel stops a plan between its actions. `planLength` (1-6,
  default 6; 1 turns plans off).
- **Values read in code.** For a flat `want.data` schema (at most 6 string or number fields) the page text is sent with
  numbered lines and the request asks which line holds each field (`value_N`); when the decision confirms the goal,
  code reads the fields from those lines and no extract is made. A field that is unsure, missing or not a number by
  its grammar falls back to the extract. `valuePointers` (default true).
- **Extract beside the decision.** When this look is likely the last one (the goal triage says the start page answers
  the goal, or the previous plan expected the goal met), the extract starts beside the decision on an unmarked capture
  and is used only if the decision confirms the goal on that same page. An unused one is counted in
  `stats.unusedCalls`. `speculativeExtract` (default true).
- **Parallel awaits.** `on: "auto"` starts the managed Chrome process while the routing question is asked (no tab before
  the route is known); that routing question and the start-page triage are one request; `browser.ask` reads the
  snapshot, screenshot and text together; step screenshots are saved beside the decision. Two actions never run at once.
- `stats.modelCalls` counts every model request of the task, the unused ones included; `stats.plannedActions` the
  actions taken from a plan.

## Mouse gestures by code

The managed backend does mouse gestures with CDP mouse and key events (never the person's cursor), each settled like a
click: `double_click`, `right_click`, `hover`, `click_at` (a viewport point), `drag` (to an element or a point;
`hold` keeps the button down, `drag_move` moves or releases it; an HTML drag is intercepted with
`Input.setInterceptDrags` and finished with drag events) and `set_value` (a range input or role=slider, by its arrow
keys, a far range value first clicked near its spot). The app backend answers `unsupported_on_backend`.

The user backend (the person's own Chrome) does the same kinds through the Marley extension's chrome.debugger verbs
(`hover`, `dblclick`, `contextmenu`, `clickAt`, `drag` with `hold`, `dragMove`, `dragCancel`, `setValue`,
`pointerAt`; chrome-extension/gestures.js): CDP mouse events in that background tab, never the person's pointer, while
Chrome shows its "is being debugged" bar. Its snapshot then carries `gestures` and `range` per element, and the grid and
the held-drag ring are drawn on the picture, never on the person's page. Whether gestures are offered is decided once,
from the verbs the extension lists in its hello when it connects: an older build lists none, so every gesture kind is
`unsupported_on_backend` without a call. A secret field is refused for every ref verb (in the tab and again in the
extension), and a held drag is cancelled on release, on close, when the bridge disconnects and when the tab closes.

The page reader lists what a page answers to even without a role: before each snapshot the tab reads every listener in
the document with one `DOMDebugger.getEventListeners` call (1-6 ms on the fixtures) and hands the snapshot script the
listening elements. An element with a click, double-click, right-click, hover or drag listener, an on\* handler,
`draggable="true"` or a pointer/grab cursor of its own is listed as `generic` (or `canvas`, `img`...) with
`gestures`; a click-only wrapper around a real control is left out and at most 80 are listed. Rows scrolled out of a
list or clipped by a box count as offscreen.

`browser.task` offers a gesture only where the page gives that reason (`double_click eN` for a dblclick listener,
`right_click` for contextmenu, `hover` for mouseenter/over, `drag` for pointer/mouse down or dragstart, `set` for a
slider, `click_at` for a canvas, picture or drawing with a click listener), so a page with no such listener gets the
offers it always had. A slider's value is a conditional choice question in the same request (`value_eN`, engine/gestures.ts).
Where a drag drops and where inside a drawing to click are found by looking (engine/point.ts): a labelled grid over the
region, a coarse and a fine cell pick (two short decide calls); a drag then looks again with the button held and moves
by a far, plain or little step until the page shows it where the goal wants, then lets go. `browser.live.tools` has the
same gestures as tools (`double_click`, `right_click`, `hover`, `drag`, `set_value`, `click_at`; points in 0-1000 of
the visible page).

## The pointer: Dexter-1 as fallback hands

Some steps have no element to act on: a drag, a hover menu, a right-click, a double-click, a canvas, a control with
no label. On the managed backend, when [Dexter-1](https://github.com/Steelman-Labs/dexter) is installed, the decision
gets one more choice, `pointer`. Decisions still routes every step. Picking `pointer` costs one schema call that writes
the instruction (`Double-click the "Invoice 42" row`) and says when the gesture ends: `release` for a click,
`status` for a double-click, drag, hover or scroll. When the host's default schema model refuses, `pointerModel` is
asked once; otherwise the goal is the instruction.

- **Server:** `DEXTER_URL` or `dexterUrl` (default `ws://127.0.0.1:8765/ws`). A local URL with nothing listening
  starts `<dexterHome>/server/.venv/bin/dexter-server serve --device mlx` (default `~/.marshal/dexter/dexter`; the
  first start downloads the weights). It and the sidecar stop after 10 idle minutes and when the extension stops.
- **Input:** Dexter's own Python client runs as a stdio sidecar (`src/hands/sidecar.py`). It gets frames from the tab
  screencast (with a drawn cursor) and sends its mouse events back, which go into the tab as CDP
  `Input.dispatchMouseEvent`. The real cursor never moves.
- **Where:** the managed Chrome only. The person's Chrome and apps answer `needs_input`. `browser.session.act` takes
  `{kind: "pointer", instruction, end?}`, `browser.live.tools` has a `pointer` tool, and `browser.status` reports
  `hands`.
- A pointer gesture has no element, so the per-element guards do not see it; only the decision's `needs_owner`
  question guards it.

Models are reached only through the host's `marshal.models.decide` (marshal-sdk, or Marshal desktop when it offers
it) and @marshal/live's `live.drive.*`: the extension holds no provider URL, key or model name, and has no Jev dependency.

## The managed backend

Chrome is driven over `--remote-debugging-pipe`, so no debugging port is opened, and nothing attaches to the person's
Chrome. At most two processes start, on first use:

- `agent`: a lasting profile (`~/.marshal/browser/profiles/agent`, or `profileRoot`), so logins persist. Headless
  unless `headed` is set or, on Linux, a `DISPLAY` exists. The folder is 0700. On macOS its cookies are encrypted with
  the login keychain ("Chrome Safe Storage"), not the mock keychain's fixed key; logins saved by an earlier version
  (mock key) cannot be read after this change, so the agent signs in again once. Linux keeps the basic store.
- `visitor` (the default) and `offline`: one throwaway, headless process. Each session gets its own fresh browser
  context (no cookies, no storage). `visitor` never intercepts a request (no Fetch domain, zygstinct rule SB21),
  except behind a proxy that needs a login (see Configuration).
  `offline` sends every request, loopback included, to a dead proxy, so only `data:` and pages already in memory
  render. Its profile sets `webrtc.ip_handling_policy` to `disable_non_proxied_udp`, so a page cannot reach a STUN
  server from `offline` or learn the machine's public address from `visitor`; component updates and background
  networking are off. The temporary folder is removed on close, on process exit, and by the next start when a host
  died before either.

## The user backend

The person's own signed-in Chrome, behind the same `Target` (`src/user/`). This package carries both halves, so
installing `@marshal/browser` alone is enough (no `@zygstinct/browser-bridge`):

- **The Chrome extension:** `chrome-extension/` of zyg-edge/marley-browser-extension at a pinned commit of `main`
  (developer channel: `SITE_INSTALL = false`, no `update_url`), vendored unchanged in `vendor/chrome-extension` with
  per-file sha256 and a tree hash in `vendor/chrome-extension.lock.json`, and copied by the build to
  `dist/chrome-extension` (no links; the build checks it against the lock). It runs no model; it only exposes browser
  controls. Re-pin with
  `node scripts/sync-chrome-extension.mjs --repo <checkout> --commit <sha on main>` (an unmerged branch is refused);
  `--check [--dir <folder>]` verifies a folder.
- **A stable folder for it:** Marshal installs each version of an extension in a new folder, so at activation the
  carried files are copied (checked against the lock, unchanged files not rewritten, links refused) to
  `chromeExtensionDir` (default `~/.marshal/browser/chrome-extension`). That folder is the one setup names for
  Load unpacked; a new pin replaces it in one rename, and Chrome picks it up on its next start or Reload.
- **The bridge socket** (`src/user/local-bridge.ts`, ported from that repo's `marshal-extension`): `ws://127.0.0.1:17373/bridge`
  (`bridgePort` to change it), loopback only, only the carried extension's own origin
  (`chrome-extension://<id>`, the id fixed by its manifest `key` and recorded in the lock; another installed extension is
  refused), masked client frames only (RFC 6455; an unmasked frame closes with 1002), the newest browser wins, a browser
  silent for 65 s is dropped. It offers the user backend the `browserbridge.*` verbs it uses and no `evaluate`;
  `tabs.open`/`tabs.navigate` take only http(s) (or back/forward/reload). Screenshots go to private 0600 files.
  `/health` answers `{"service":"marshal-browser"}`.
- **When the port is taken** (by the old `@zygstinct/browser-bridge`, another Marshal with this package, or anything
  else), nothing is routed through the holder: `browser.status` says `port_in_use`, names the holder (from its
  `/health`) and gives the steps for it, and the bridge binds again on the next status once the port is free.

- `on: "user"` on `browser.session.open`, `browser.ask` and `browser.task` opens a **background** tab
  (`active: false`) in the bridge's "Marley" tab group, at the given url. It never adopts a tab the person already has,
  never focuses Chrome, and closes only the tab it opened.
- `on: "auto"` (the task default) asks one decide predicate whether the goal needs the person's own login
  (`needsLogin` skips it). Such a goal runs in the person's Chrome when it is paired; otherwise the task stops with
  `needs_owner` / `connect your browser` and the pairing reason. It never falls back to the managed Chrome. Other goals
  go to the managed Chrome without touching the bridge.
- `browser.status` reports `user` as `paired` or, when it is not ready, one of these reasons:

  - `port_in_use`: another program holds the bridge port (see above);
  - `no_socket`: the bridge could not listen;
  - `control_off`: the person switched control off;
  - `not_connected`: no Chrome attached;
  - `error`: the bridge did not answer its status.

  `control_off` needs zyg-edge/marley-browser-extension#4; the carried main build reports `not_connected`.

  When it is not ready, the status, a refused `on: "user"` session or `browser.ask` (`status: "needs_owner"`,
  `reason: "user_browser_not_paired"`) and a task stopped with `connect your browser` carry `setup`: the reason, a
  summary and the steps for that reason. For `not_connected`: in Chrome, chrome://extensions, Developer mode, Load
  unpacked with the absolute folder in `setup.chromeExtension.folder` (remove a Marley extension from the Marley website
  first: same extension id), then enter `setup.chromeExtension.bridgeAddress` in the popup's "Developer: Marshal
  bridge" and keep "Let Marley use this browser" on. `setup.otherInstalls` and `setup.websiteInstall` say that the
  website download and a Chrome Web Store copy pair only with Marley's cloud relay and never connect Marshal. There is
  no Chrome Web Store listing (`storeListing: null`).

- **Snapshot:** the same `eN` shape. The bridge's own refs become `node`. A field is secret when it is a password,
  the bridge masked its value, or the bridge flags it `secret`. The carried main build masks only a field that holds
  a value, so an empty one-time-code field is not seen as secret until #4 (which flags it) is merged and re-pinned.
  - Secret fields are never typed into or clicked, even by a direct `browser.session.act`.
  - `select` is refused: the bridge reports no options yet.
- **Decisions and Gemini are text-only** on this backend unless the `userVision` config is true (a per-call `vision` cannot turn
  it on). Pictures of the person's pages do not go to the model provider by default.
- **Screenshots:** marked screenshots are still made for the caller. The bridge's PNG is decoded, boxed and labelled in
  plain JS (zlib, bundled jpeg-js); nothing is drawn in the person's page. The bridge's file is removed after reading.
- **`screencast()`:** one polled screenshot per second. Forwarded frames need #4 and the bridge verbs for them.
- **Forms:** the carried build reports no form targets, so `browser.task` stops with `needs_owner` /
  `form_target_unknown` before submitting a form that holds a supplied value.

## The app backend (macOS)

`on: "app"` with `app` (a bundle id such as `com.apple.calculator`, or an app name) runs the same step engine on one app
window. The Swift helper `native/ax-helper` (a long-lived JSON Lines process, staged into `dist/native` by the build)
reads the window's Accessibility tree into the same `eN` snapshot and draws the marked window screenshot itself (the
bundle loads no image library); every decision carries it, as on the managed backend.

- An app that is not running is opened in the background (never activated) and quit when the task or session ends; an
  app that was already running is driven but never quit. `launch: false` stops with `app_not_running` instead.
- When several copies of an app run, a copy started by automation (headless, a debugging pipe or port, a profile under
  `~/.marshal/browser` or a temporary `marshal-browser-*` folder) is never picked by name, so `app: "Google Chrome"`
  reaches the person's Chrome. `pid` picks one copy exactly (a test drives its own Chrome this way).
- Actions are Accessibility first: AXPress (or selection), setting a field's value, AXConfirm for `submit`, paging the
  scroll bar. None moves the pointer or brings the app to the front, and menus (which open on screen) are not read. A
  step that only real keyboard/mouse input could do stops with `needs_input` / `real_input_required`, unless the caller
  sets `allowRealInput: true`; then the click, keys, text or scroll are posted to the app in the background
  (`CGEvent.postToPid` from a private event source): the app stays behind, the pointer does not move, the person keeps
  working in their own app, and the trace says real input was used. A typed value is read back; only when background
  typing did not land and the caller also set `allowForeground: true` is the app brought to the front for it.
- The helper's `keys` (`{op:'keys', pid, keys:[{name, modifiers?}]}`) and `typeText` (`{op:'typeText', pid, text}`)
  ops post keys or text to one app in the background and answer the frontmost app before and after.
- Password fields (AXSecureTextField) are never offered and their value is never read. Typed text comes only from
  `values`.
- A control stops with `needs_owner` on a typed Accessibility signal, never on its label: window controls
  (close/minimize/zoom/full screen subroles), the default button of a sheet or dialog, and Enter in a field of such a
  sheet. Accessibility has no standard "destructive" attribute, so sending, deleting or paying through an ordinary
  button is the model's `ask_owner` / `needs_owner` answer.
- `browser.status` reports Accessibility and Screen Recording (each with the reason and the System Settings link when
  missing), whether the screen is locked (macOS then shows Accessibility clients no windows) and the running apps.
- With few labelled controls (Electron, canvas apps), the OCR helper `native/ocr-helper` adds the window's text; its
  lines become click targets only with `allowRealInput`, since a point with no element behind it needs a real click.

## Permissions

Each capability asks `marshal.tool.invoke:<name>`. `browser.session.evaluate` is high (any script in a managed page,
including the `agent` profile's sites). `browser.task`, `browser.ask` and `browser.session.open` are medium;
their reason says the risk is high with `profile: "agent"` (the agent's lasting logins) or `on: "user"` (the person's
own Chrome). Marshal's permission is per capability, so the input does not change the prompt's level.

## Configuration

`chromePath`, `profileRoot`, `headed`, `artifactDir`, `driver`, `scriptsDir`, `minConfidence`, `maxSteps`, `wallMs`, `vision`,
`keepStepShots`, `planLength`, `valuePointers`, `speculativeExtract`, `userVision`, `axHelperPath`, `ocrHelperPath`, `ffmpegPath`,
`bridgePort`, `chromeExtensionDir`, `dexterUrl`, `dexterHome`, `pointerModel` (see `runtime-extension.json`).
Without `chromePath`, Chrome comes from `MARSHAL_BROWSER_CHROME`, then `MARSHAL_SDK_CHROME` (the Chrome a marshal-sdk host
found), then the usual install paths. On Linux, Chrome gets `--disable-dev-shm-usage` (containers give /dev/shm 64 MB),
and `--no-sandbox` only when the process runs as root (Chrome refuses to start as root otherwise).

A proxy that needs a login works on Linux, where Chrome takes the proxy from the environment: with
`HTTPS_PROXY=http://user:password@host:port` (or `HTTP_PROXY`), the extension answers the proxy when it asks. Only that
proxy gets the login, never a website that asks for a password, and it isn't on a command line, in a page or in a log.
Chrome asks only about requests it shows the extension, so `agent` and `visitor` tabs then pass each request through
CDP Fetch, unchanged. If the proxy opens HTTPS with certificates of its own, `MARSHAL_BROWSER_PROXY_CA` names a PEM file
with its authority, and Chrome trusts that one too. Without a login in the environment nothing changes.

## Build and test

```bash
npm install
npm run build      # tsc --noEmit + esbuild -> dist/runtime.cjs; on macOS also swift build + stage both helpers
                   # (run it first: the bundle, dist/chrome-extension and org-archive tests check the build output)
npx vitest run     # engine (fake decide), app backend (fake helper process), units, manifest/bundle allow-list,
                   # real Chrome (skipped without Chrome), lifecycle/screencast/watch/recorder units, and a real
                   # Chrome + ffmpeg recording checked with ffprobe (skipped without ffmpeg)
node scripts/mutate-app-guards.mjs   # removes each app guard in turn; every removal must fail a test
node scripts/mutate-session-guards.mjs   # the same for the session operations, the Chrome setup, the carried bridge
                                         # and the carried Chrome extension (needs Chrome; --only <name prefix>)
# tests/user.real.test.ts: the carried extension in a throwaway Chrome for Testing profile and the carried bridge
# (MB_CHROME_FOR_TESTING, else Playwright's cached Chrome for Testing; skipped without one; never the person's Chrome)
# the same through a clean marshal-sdk host with only this package (stage it without links first):
node scripts/prove-user-carried.mjs --sdk <marshal-sdk dist/src/index.js> --package <copy> --out <dir> [--port-in-use 17373]
npm run pack:org -- --out <dir>   # the org catalog archive: browser-<version>.tgz (helpers 0755, no links), .sha256, index.json
```

Marshal's own extension packer writes every file 0644 and would strip `+x` from `dist/native/*`, so the org catalog
takes the archive `pack:org` builds (tests/pack-org.test.ts extracts it and runs the helpers). One archive per version:
bump `version` in both `package.json` and `runtime-extension.json` (the script refuses a mismatch).
