"""Dexter-1 hands for @marshal/browser: Dexter's own client (vla_client.ThinSession) over stdin/stdout JSON lines.

The browser extension owns the page: it sends frames ({op: frame}) and acts ({op: act}); this process plays the model's
mouse output back as {op: mouse} lines, which the extension sends into the tab (CDP Input events). Nothing here touches the
real screen or cursor. Run with the Dexter server's venv python: python -I sidecar.py <ws url>.
"""
import base64, io, json, sys, threading, time
from PIL import Image, ImageDraw
from vla_client.session import ThinSession, FixedEndpoint, Phase, EndRule
from vla_client.screen import ScreenPoint, MouseCommand
from vla_protocol import Rect, Platform

URL = sys.argv[1]
out_lock = threading.Lock()


def emit(message):
    with out_lock:
        sys.stdout.write(json.dumps(message) + '\n')
        sys.stdout.flush()


ARROW = [(0, 0), (0, 17), (4, 13), (7, 20), (10, 19), (7, 12), (12, 12)]
DOUBLE_S = 0.5


class Screen:
    def __init__(self):
        self.w, self.h = 1280, 800
        self.image = Image.new('RGB', (self.w, self.h), 'white')
        self.point = ScreenPoint(self.w // 2, self.h // 2)
        self.left = self.right = False
        self.last_press = (0.0, None, 0)

    # Desktop
    def display_rects(self):
        return (Rect(0, 0, self.w, self.h),)

    def list_windows(self):
        return ()

    def position(self):
        return self.point

    def mouse(self, kind, button='none', count=0, delta=0):
        emit({'op': 'mouse', 'type': kind, 'x': self.point.x, 'y': self.point.y, 'button': button,
              'buttons': (1 if self.left else 0) | (2 if self.right else 0), 'clickCount': count, 'deltaY': delta})

    def apply(self, command: MouseCommand):
        if command.position != self.point:
            self.point = command.position
            self.mouse('move', 'left' if self.left else ('right' if self.right else 'none'))
        for name in ('left', 'right'):
            want = command.left_down if name == 'left' else command.right_down
            if want == getattr(self, name):
                continue
            if want:
                now = time.monotonic()
                at, where, count = self.last_press
                near = where is not None and abs(where.x - self.point.x) < 6 and abs(where.y - self.point.y) < 6
                count = count + 1 if near and now - at < DOUBLE_S else 1
                self.last_press = (now, self.point, count)
                setattr(self, name, True)
                self.mouse('down', name, count)
            else:
                setattr(self, name, False)
                self.mouse('up', name, self.last_press[2])
        if command.scroll_ticks:
            # A positive tick scrolls up on macOS (Quartz line units); a page wheel delta is positive downward.
            self.mouse('wheel', 'none', 0, -60 * command.scroll_ticks)

    def release_all(self):
        if self.left:
            self.left = False
            self.mouse('up', 'left', 1)
        if self.right:
            self.right = False
            self.mouse('up', 'right', 1)

    def type_text(self, text):
        raise RuntimeError('typing goes through the browser, not the mouse model')

    def press_keys(self, keys):
        raise RuntimeError('keys go through the browser, not the mouse model')

    # FrameSource
    def start(self, display):
        pass

    def newest(self, rect):
        image = self.image.copy()
        draw = ImageDraw.Draw(image)
        x, y = self.point.x, self.point.y
        draw.polygon([(x + a, y + b) for a, b in ARROW], fill='black', outline='white')
        image = image.crop((rect.x, rect.y, rect.x + rect.w, rect.y + rect.h))
        buffer = io.BytesIO()
        image.save(buffer, format='JPEG', quality=50)
        return buffer.getvalue()

    def check(self):
        pass

    def stop(self):
        pass

    def restarts(self):
        return ()


screen = Screen()
session = None


def open_session(w, h):
    global session
    if session is not None and (w, h) == (screen.w, screen.h) and session.state().phase is Phase.READY:
        return
    if session is not None:
        try:
            session.close()
        except Exception:
            pass
    screen.w, screen.h = w, h
    screen.image = screen.image.resize((w, h))
    screen.point = ScreenPoint(w // 2, h // 2)
    session = ThinSession(FixedEndpoint(URL, None), screen, screen, Platform.MACOS, '0.1.0')
    session.open()
    started = time.monotonic()
    while session.state().phase is not Phase.READY:
        state = session.state()
        if state.phase in (Phase.CLOSED, Phase.FAILED):
            raise RuntimeError(state.shown())
        if time.monotonic() - started > 120:
            raise RuntimeError('the Dexter session did not open in 120 s')
        time.sleep(0.05)


def act(message):
    try:
        open_session(int(message['w']), int(message['h']))
        end = session.play_pointer(message['instruction'], None, float(message.get('timeout_s', 15)), threading.Event(),
                                   EndRule.STATUS if message.get('end') == 'status' else EndRule.RELEASE)
        emit({'op': 'result', 'id': message['id'], 'ok': True, 'how': end.how.value, 'seconds': end.seconds,
              'cursor': [screen.point.x, screen.point.y]})
    except Exception as error:
        try:
            screen.release_all()
        except Exception:
            pass
        emit({'op': 'result', 'id': message['id'], 'ok': False, 'error': repr(error)[:400]})


emit({'op': 'ready'})
for line in sys.stdin:
    try:
        message = json.loads(line)
    except ValueError:
        continue
    op = message.get('op')
    if op == 'frame':
        image = Image.open(io.BytesIO(base64.b64decode(message['jpeg']))).convert('RGB')
        w, h = int(message['w']), int(message['h'])
        screen.image = image if image.size == (w, h) else image.resize((w, h))
    elif op == 'act':
        threading.Thread(target=act, args=(message,), daemon=True).start()
    elif op == 'quit':
        break
if session is not None:
    try:
        session.close()
    except Exception:
        pass
