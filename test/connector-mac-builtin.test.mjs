import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {createRequire} from 'node:module'
import {fileURLToPath} from 'node:url'
import {test} from 'node:test'

// A Mac's desktop without Screen Sharing: the connector copies the screen (CoreGraphics), sends big
// changes as JPEG (ImageIO) and exact ones as ZRLE, and moves the mouse and types (CGEvent), from a
// child process started for each viewing. Apple's frameworks only exist on a Mac, so these tests give
// the code stand-ins for them and check everything around them.
const require = createRequire(import.meta.url)
// noVNC's logging looks for a browser window when it loads.
globalThis.window ??= {console}
const Tight = require('@novnc/novnc/lib/decoders/tight.js').default
const AGENT = fileURLToPath(new URL('../connector/agent.py', import.meta.url))
const py = (code) => {
	const r = spawnSync('python3', ['-c', `import importlib.util, sys, json, os, struct, threading, time, ctypes, io, subprocess\nspec = importlib.util.spec_from_file_location("agent", sys.argv[1])\nm = importlib.util.module_from_spec(spec)\nspec.loader.exec_module(m)\n${code}`, AGENT], {encoding: 'utf8', maxBuffer: 64 * 1024 * 1024})
	assert.equal(r.status, 0, r.stderr)
	return r.stdout.trim()
}

// An RfbScreen with a viewer that has said hello, taken 32-bit colour and the given encodings.
const SCREEN = `
class Clock:
    t = 100.0
    def __call__(self): return self.t
def frame(w, h, fill=0, spots=()):
    px = bytearray(bytes([fill, fill, fill, 0]) * (w * h))
    for (x, y, c) in spots:
        i = (y * w + x) * 4; px[i:i + 4] = bytes([c, c, c, 0])
    return (w, h, bytes(px))
def viewer(encodings, jpeg=None, w=256, h=192):
    sent, calls, clock = [], [], Clock()
    def jp(fr, x, y, rw, rh, q):
        calls.append((x, y, rw, rh, q))
        return jpeg(x, y, rw, rh) if jpeg else None
    s = m.RfbScreen(sent.append, lambda: frame(w, h), name=b"Mac", clock=clock, jpeg=jp if jpeg else None)
    s.feed(b"RFB 003.008\\n" + b"\\x01" + b"\\x00")
    s.feed(b"\\x00\\x00\\x00\\x00" + struct.pack(">BBBBHHHBBB3x", 32, 24, 0, 1, 255, 255, 255, 16, 8, 0))
    s.feed(struct.pack(">BxH", 2, len(encodings)) + struct.pack(">%di" % len(encodings), *encodings))
    del sent[:]
    return s, sent, calls, clock
def rects(msg):
    n = struct.unpack(">H", msg[2:4])[0]
    out, at = [], 4
    for _ in range(n):
        x, y, w, h, enc = struct.unpack(">HHHHi", msg[at:at + 12]); at += 12
        if enc == 16:
            ln = struct.unpack(">I", msg[at:at + 4])[0]; at += 4 + ln
        elif enc == 7:
            assert msg[at] == 0x90; at += 1
            ln, shift = 0, 0
            while True:
                b = msg[at]; at += 1; ln |= (b & 0x7f) << shift; shift += 7
                if not b & 0x80 or shift == 21: break
            at += ln
        out.append((x, y, w, h, enc))
    assert at == len(msg), (at, len(msg))
    return out
`

test('big changes go as JPEG when the viewer takes Tight, and are sent again exactly once still', () => {
	const r = JSON.parse(
		py(`${SCREEN}
s, sent, calls, clock = viewer([7, 16, -32 + 6], jpeg=lambda x, y, w, h: b"J" * 50)
s.update(frame(256, 192))
first = rects(sent[-1])
# A typed letter: one 64-pixel square changes. It stays exact.
s.update(frame(256, 192, spots=[(70, 70, 200)]))
small = rects(sent[-1])
# Nothing changes, but not for long enough: nothing is sent.
clock.t += 0.1
quiet = s.update(frame(256, 192, spots=[(70, 70, 200)]))
# Still long enough: every square that went as JPEG goes again as ZRLE.
clock.t += 0.5
s.update(frame(256, 192, spots=[(70, 70, 200)]))
refined = rects(sent[-1])
again = s.update(frame(256, 192, spots=[(70, 70, 200)]))
print(json.dumps({"first": first, "small": small, "quiet": quiet, "refined": refined, "again": again, "q": [c[4] for c in calls]}))
`),
	)
	assert.ok(r.first.length > 0 && r.first.every((x) => x[4] === 7), 'the whole first picture is JPEG')
	assert.deepEqual(r.small, [[64, 64, 64, 64, 16]], 'one exact square')
	assert.equal(r.quiet, false)
	const refinedArea = r.refined.reduce((n, x) => n + x[2] * x[3], 0)
	assert.ok(r.refined.every((x) => x[4] === 16), 'refined exactly')
	assert.equal(refinedArea, 256 * 192 - 64 * 64, 'every JPEG square but the one already sent exact')
	assert.equal(r.again, false, 'refined once, then quiet')
	assert.ok(r.q.every((q) => q === 6), 'the viewer’s quality level')
})

test('without Tight, or with no JPEG maker (Windows), every picture is exact as before', () => {
	const r = JSON.parse(
		py(`${SCREEN}
s, sent, calls, _ = viewer([16, -26], jpeg=lambda x, y, w, h: b"J")
s.update(frame(256, 192))
no_tight = rects(sent[-1])
s2, sent2, calls2, _ = viewer([7, 16, -26])
s2.update(frame(256, 192))
print(json.dumps({"a": [x[4] for x in no_tight], "ac": len(calls), "b": [x[4] for x in rects(sent2[-1])]}))
`),
	)
	assert.ok(r.a.every((e) => e === 16) && r.ac === 0)
	assert.ok(r.b.every((e) => e === 16))
})

test('a JPEG that fails or is too big goes exact instead', () => {
	const r = JSON.parse(
		py(`${SCREEN}
def boom(x, y, w, h): raise RuntimeError("ImageIO said no")
s, sent, _c, _ = viewer([7, 16, -26], jpeg=boom)
s.update(frame(256, 192))
print(json.dumps({"encs": [x[4] for x in rects(sent[-1])], "lossy": len(s.lossy)}))
`),
	)
	assert.ok(r.encs.every((e) => e === 16))
	assert.equal(r.lossy, 0)
})

test('noVNC’s own Tight decoder reads the JPEG rectangles, with 1, 2 and 3-byte lengths', () => {
	const out = JSON.parse(py(`print(json.dumps([m.tight_jpeg_rect(1, 2, 300, 64, bytes([i % 251 for i in range(n)]))[12:].hex() for n in (100, 5000, 70000)]))`))
	const lens = [100, 5000, 70000]
	out.forEach((hex, i) => {
		const buf = Buffer.from(hex, 'hex')
		let at = 0
		const sock = {
			rQwait: (_m, n) => buf.length - at < n,
			rQshift8: () => buf[at++],
			rQshiftBytes(n) {
				at += n
				return new Uint8Array(buf.subarray(at - n, at))
			},
			rQpeekBytes: (n) => new Uint8Array(buf.subarray(at, at + n)),
			rQskipBytes(n) {
				at += n
			},
		}
		let got = null
		const display = {imageRect: (x, y, w, h, mime, data) => (got = {x, y, w, h, mime, n: data.length, first: data[0], last: data[data.length - 1]})}
		assert.equal(new Tight().decodeRect(1, 2, 300, 64, sock, display, 24), true)
		assert.equal(at, buf.length, 'nothing left over')
		assert.deepEqual(got, {x: 1, y: 2, w: 300, h: 64, mime: 'image/jpeg', n: lens[i], first: 0, last: (lens[i] - 1) % 251})
	})
})

// Stand-ins for CoreGraphics: a Retina display 1440×900 points (2880×1800 pixels).
const FAKE_CG = `
class FakeCG:
    def __init__(self, screen=True, inputs=True, w=1440.0, h=900.0, ox=0.0, oy=0.0):
        self.screen, self.inputs, self.w, self.h, self.ox, self.oy = screen, inputs, w, h, ox, oy
        self.drawn, self.released, self.events = [], [], []
    def screen_allowed(self): return self.screen
    def input_allowed(self): return self.inputs
    def pooled(self, work, *args): return work(*args)
    def layout_keys(self): return {}
    def rgb(self): return 1
    def space_release(self, s): pass
    def main_display(self): return 7
    def display_bounds(self, d): return m.CGRect(m.CGPoint(self.ox, self.oy), m.CGSize(self.w, self.h))
    def display_image(self, d): return 99
    def image_release(self, i): self.released.append(i)
    def bitmap(self, addr, w, h, bpc, bpr, space, info):
        self.info = info
        return addr
    def interpolation(self, ctx, q): pass
    def context_release(self, ctx): pass
    def draw(self, ctx, rect, img):
        self.drawn.append((rect.size.width, rect.size.height))
        ctypes.memset(ctx, 0x40, int(rect.size.width * rect.size.height * 4))
`

test('the picture is the display’s size in points, not Retina pixels, and capped for big displays', () => {
	const r = JSON.parse(
		py(`${FAKE_CG}
cg = FakeCG()
g = m._MacGrab(cg)
w, h, px = g.grab()
p = g.place(0, 0), g.place(1439, 899)
big = FakeCG(w=3840.0, h=2160.0, ox=-3840.0, oy=0.0)
g2 = m._MacGrab(big, max_side=1920)
w2, h2, _ = g2.grab()
print(json.dumps({"size": [w, h], "len": len(px), "byte": px[0], "info": cg.info, "rel": cg.released, "p": p, "size2": [w2, h2], "p2": g2.place(0, 0), "p3": g2.place(1919, 1079)}))
`),
	)
	assert.deepEqual(r.size, [1440, 900])
	assert.equal(r.len, 1440 * 900 * 4)
	assert.equal(r.byte, 0x40)
	assert.equal(r.info, (2 << 12) | 6, 'BGRx in memory')
	assert.deepEqual(r.rel, [99], 'the display’s picture is let go')
	assert.deepEqual(r.p, [[0.5, 0.5], [1439.5, 899.5]])
	assert.deepEqual(r.size2, [1920, 1080])
	assert.deepEqual(r.p2, [-3839, 1], 'a display left of the main one, at half size')
	assert.deepEqual(r.p3, [-1, 2159])
})

const INPUT = `
class Ev:
    def __init__(self): self.log = []
    def mouse(self, kind, x, y, button, clicks, flags): self.log.append(["mouse", kind, x, y, button, clicks, flags])
    def scroll(self, dy, dx, flags): self.log.append(["scroll", dy, dx, flags])
    def key(self, code, down, flags, text=None): self.log.append(["key", code, down, flags, text])
class Clock:
    t = 50.0
    def __call__(self): return self.t
ev, clock = Ev(), Clock()
inp = m._MacInput(ev, lambda x, y: (x * 2.0, y * 2.0), clock=clock)
`

test('the mouse: moves, clicks, double-clicks, drags, the right button and the wheel', () => {
	const log = JSON.parse(
		py(`${INPUT}
inp.pointer(0, 10, 10)
inp.pointer(1, 10, 10); inp.pointer(0, 10, 10)
clock.t += 0.2
inp.pointer(1, 10, 10); inp.pointer(0, 10, 10)
clock.t += 2
inp.pointer(1, 10, 10); inp.pointer(1, 30, 10); inp.pointer(0, 30, 10)
inp.pointer(4, 30, 10); inp.pointer(0, 30, 10)
inp.pointer(8, 30, 10); inp.pointer(0, 30, 10); inp.pointer(16, 30, 10); inp.pointer(0, 30, 10)
print(json.dumps(ev.log))
`),
	)
	assert.deepEqual(log, [
		['mouse', 5, 20, 20, 0, 0, 0],
		['mouse', 1, 20, 20, 0, 1, 0],
		['mouse', 2, 20, 20, 0, 1, 0],
		['mouse', 1, 20, 20, 0, 2, 0],
		['mouse', 2, 20, 20, 0, 2, 0],
		['mouse', 1, 20, 20, 0, 1, 0],
		['mouse', 6, 60, 20, 0, 0, 0],
		['mouse', 2, 60, 20, 0, 1, 0],
		['mouse', 3, 60, 20, 1, 1, 0],
		['mouse', 4, 60, 20, 1, 1, 0],
		['scroll', 1, 0, 0],
		['scroll', -1, 0, 0],
	])
})

test('keys: text goes as itself, shortcuts as their keys, Super is Command', () => {
	const log = JSON.parse(
		py(`${INPUT}
inp.key(True, ord("a")); inp.key(False, ord("a"))
inp.key(True, 0xFFE1); inp.key(True, ord("A")); inp.key(False, 0xFFE1); inp.key(False, ord("A"))
inp.key(True, 0xFFEB); inp.key(True, ord("c")); inp.key(False, ord("c")); inp.key(False, 0xFFEB)
inp.key(True, 0xFF0D); inp.key(False, 0xFF0D)
inp.key(True, 0x20AC); inp.key(False, 0x20AC)
inp.key(True, 0xFFE3); inp.key(True, ord("!")); inp.key(False, ord("!")); inp.key(False, 0xFFE3)
inp.key(True, 0x0101F600)
print(json.dumps(ev.log))
`),
	)
	assert.deepEqual(log, [
		['key', 0, true, 0, 'a'],
		['key', 0, false, 0, 'a'],
		['key', 56, true, 0x20000, null],
		['key', 0, true, 0x20000, 'A'],
		['key', 56, false, 0, null],
		['key', 0, false, 0, 'A'],
		['key', 55, true, 0x100000, null],
		['key', 8, true, 0x100000, null],
		['key', 8, false, 0x100000, null],
		['key', 55, false, 0, null],
		['key', 36, true, 0, null],
		['key', 36, false, 0, null],
		['key', 0, true, 0, '€'],
		['key', 0, false, 0, '€'],
		['key', 59, true, 0x40000, null],
		['key', 18, true, 0x40000, null],
		['key', 18, false, 0x40000, null],
		['key', 59, false, 0, null],
		['key', 0, true, 0, '😀'],
	])
})

test('the child process says why when macOS hasn’t allowed it, and serves VNC when it has', () => {
	const r = JSON.parse(
		py(`${FAKE_CG}
m.mac_python_name = lambda executable=None: "python3.12"
def serve(cg, feed=b""):
    r, w = os.pipe(); os.write(w, feed); os.close(w)
    out, err = io.BytesIO(), io.StringIO()
    code = m.mac_screen_serve(cg=cg, stdin_fd=r, out=out, err=err)
    os.close(r)
    return code, out.getvalue(), err.getvalue()
no_screen = serve(FakeCG(screen=False))
no_input = serve(FakeCG(inputs=False))
cg = FakeCG()
m._MacEvents = lambda c: None
m._MacJpeg = lambda c: None
code, out, err = serve(cg, b"RFB 003.008\\n\\x01\\x00")
print(json.dumps({"a": [no_screen[0], no_screen[2]], "b": [no_input[0], no_input[2]], "code": code, "err": err, "out": out[:12].decode(), "sec": out[12:18].hex(), "init": list(struct.unpack(">HH", out[18:22])), "name": out[-3:].decode()}))
`),
	)
	assert.deepEqual(r.a, [2, 'error: Allow python3.12 in System Settings › Privacy & Security › Screen Recording, for the desktop.\n'])
	assert.deepEqual(r.b, [2, 'error: Allow python3.12 in System Settings › Privacy & Security › Accessibility, for mouse and keyboard.\n'])
	assert.equal(r.code, 0)
	assert.equal(r.err, 'ready\n')
	assert.equal(r.out, 'RFB 003.008\n')
	assert.equal(r.sec, '010100000000', 'no sign-in on the pipe: only the connector can reach it')
	assert.deepEqual(r.init, [1440, 900], 'the screen in points')
	assert.equal(r.name, 'Mac')
})

test('the connector passes the viewer’s bytes through the child, and says the child’s reason when it can’t start', () => {
	const r = JSON.parse(
		py(`
class WS:
    def __init__(self): self.got = []
    def send_binary(self, b): self.got.append(b)
class Conn:
    def __init__(self): self.ws, self.msgs = WS(), []
    def send(self, msg): self.msgs.append(msg)
conn = Conn()
echo = "import sys,os\\nsys.stderr.write('ready\\\\n'); sys.stderr.flush()\\nos.write(1, b'RFB 003.008\\\\n')\\nwhile True:\\n    d = os.read(0, 100)\\n    if not d: break\\n    os.write(1, b'got:' + d)\\n"
s = m.MacBuiltinScreen(conn, 5, argv=[sys.executable, "-c", echo])
s.begin()
s.write(b"hello")
end = time.time() + 5
while time.time() < end and b"".join(x[4:] for x in conn.ws.got).count(b"got:hello") == 0: time.sleep(0.02)
data = b"".join(x[4:] for x in conn.ws.got).decode()
heads = sorted(set(x[:4] for x in conn.ws.got))
s.close()
time.sleep(0.2)
try:
    m.MacBuiltinScreen(conn, 6, argv=[sys.executable, "-c", "import sys; sys.stderr.write('error: Allow python3.12 in Accessibility.\\\\n')"])
    failed = None
except RuntimeError as e:
    failed = str(e)
try:
    m.MacBuiltinScreen(conn, 7, argv=[sys.executable, "-c", "import time; time.sleep(5)"], ready_timeout=0.5)
    silent = None
except RuntimeError as e:
    silent = str(e)
print(json.dumps({"data": data, "heads": [h.hex() for h in heads], "failed": failed, "silent": silent, "exit": s.proc.poll() is not None}))
`),
	)
	assert.equal(r.data, 'RFB 003.008\ngot:hello')
	assert.deepEqual(r.heads, ['00000005'], 'all on its channel')
	assert.equal(r.failed, 'Allow python3.12 in Accessibility.')
	assert.equal(r.silent, 'This Mac’s screen couldn’t be copied.')
	assert.equal(r.exit, true, 'closing ends the child')
})

test('the connector’s own screen comes first; Screen Sharing only if it was set up before', () => {
	const r = JSON.parse(
		py(`
m.mac_python_name = lambda executable=None: "python3.12"
both = {"screen": True, "input": True}
screen_only = {"screen": True, "input": False}
none = {"screen": False, "input": False}
def kind(st, sharing_set_up, sharing_ok=True):
    return m.mac_desktop_kind(builtin=lambda: st, sharing=lambda: (sharing_ok, "off"), has_sharing=lambda: sharing_set_up)
def fail(why):
    def f(conn, ch): raise RuntimeError(why)
    return f
def opened(st, sharing_set_up, builtin=lambda c, ch: "builtin", sharing=lambda c, ch: "sharing"):
    try:
        return m.open_mac_screen(None, 1, status=lambda: st, builtin=builtin, sharing=sharing, has_sharing=lambda: sharing_set_up)
    except RuntimeError as e:
        return "error: " + str(e)
print(json.dumps({
    "k": [kind(both, True), kind(screen_only, True), kind(screen_only, False), kind(none, False), kind(none, True, False)],
    "o": [opened(both, True), opened(none, True), opened(screen_only, False), opened(none, False),
          opened(both, False, builtin=fail("Copying stopped.")), opened(both, True, builtin=fail("Copying stopped.")),
          opened(none, True, sharing=fail("Screen Sharing is off on this Mac."))],
    "len": max(len(m.mac_need_screen("python3.12").encode()), len(m.mac_need_input("python3.12").encode())),
}))
`),
	)
	assert.deepEqual(r.k[0], {kind: 'mac', ok: true, why: ''})
	assert.deepEqual(r.k[1], {kind: 'macvnc', ok: true, why: ''})
	assert.deepEqual(r.k[2], {kind: 'mac', ok: false, why: 'Allow python3.12 in System Settings › Privacy & Security › Accessibility, for mouse and keyboard.'})
	assert.deepEqual(r.k[3], {kind: 'mac', ok: false, why: 'Allow python3.12 in System Settings › Privacy & Security › Screen Recording, for the desktop.'})
	assert.equal(r.k[4].ok, false)
	assert.deepEqual(r.o.slice(0, 2), ['builtin', 'sharing'])
	assert.match(r.o[2], /^error: .*Accessibility/)
	assert.match(r.o[3], /^error: .*Screen Recording/)
	assert.equal(r.o[4], 'error: Copying stopped.')
	assert.equal(r.o[5], 'sharing', 'Screen Sharing, when the connector’s own screen fails')
	assert.equal(r.o[6], 'error: Screen Sharing is off on this Mac.')
	assert.ok(r.len <= 120, `short enough for a closing reason (${r.len} bytes)`)
})

test('permissions are checked in a fresh child, paced, and asked for once per start', () => {
	const r = JSON.parse(
		py(`
class R:
    def __init__(self, out): self.stdout = out
calls = []
def run(cmd, timeout=10):
    calls.append(cmd)
    return R('{"screen": true, "input": false}\\n')
st = m.mac_builtin_status(run=run)
broken = m.mac_builtin_status(run=lambda c, t=10: R("not json"))
n = []
def status(): n.append(1); return {"screen": False, "input": False}
m.mac_builtin_status_paced(now=0, status=status); m.mac_builtin_status_paced(now=5, status=status); m.mac_builtin_status_paced(now=11, status=status)
asks = []
first = m.mac_screen_ask_once(status=lambda: {"screen": False, "input": True}, run=lambda c, t: asks.append(c))
second = m.mac_screen_ask_once(status=lambda: {"screen": False, "input": True}, run=lambda c, t: asks.append(c))
m._mac_asked.clear()
allowed = m.mac_screen_ask_once(status=lambda: {"screen": True, "input": True}, run=lambda c, t: asks.append(c))
print(json.dumps({"st": st, "calls": calls, "broken": [broken["screen"], broken["input"]], "n": len(n), "asks": asks, "first": first, "second": second, "allowed": allowed}))
`),
	)
	assert.deepEqual(r.st, {screen: true, input: false})
	assert.deepEqual(r.calls, ['mac-screen-status'])
	assert.deepEqual(r.broken, [false, false])
	assert.equal(r.n, 2, 'checked again after 10 s while not allowed')
	assert.deepEqual(r.asks, ['mac-screen-ask'])
	assert.deepEqual([r.first, r.second, r.allowed], [true, false, false])
})

test('the child runs this connector with an isolated Python, and the Mac opens its own screen', () => {
	const r = JSON.parse(
		py(`
import inspect
src = inspect.getsource(m)
print(json.dumps({
    "child": "[sys.executable, \\"-I\\", os.path.realpath(__file__), command]" in src,
    "serve": "argv or [sys.executable, \\"-I\\", os.path.realpath(__file__), \\"mac-screen-serve\\"]" in src,
    "open": "open_mac_screen(self, ch) if IS_MAC" in src,
    "kind": "if IS_MAC:\\n        return mac_desktop_kind()" in src,
    "q": [m.mac_jpeg_quality(0), m.mac_jpeg_quality(6), m.mac_jpeg_quality(9), m.mac_jpeg_quality(42)],
}))
`),
	)
	assert.deepEqual([r.child, r.serve, r.open, r.kind], [true, true, true, true])
	assert.equal(r.q[0], 0.25)
	assert.ok(Math.abs(r.q[1] - 0.7) < 1e-9)
	assert.equal(r.q[2], 0.92)
	assert.equal(r.q[3], 0.92)
})

// The real ctypes bindings, against a C stand-in with Apple's signatures (test/fixtures): every symbol
// name, argument type, struct passed or returned by value, and pointer into a picture is checked.
const STUB_SRC = fileURLToPath(new URL('./fixtures/mac-frameworks-stub.c', import.meta.url))
const cc = spawnSync('cc', ['--version']).status === 0
test('the Mac bindings call CoreGraphics, ImageIO and CGEvent the way Apple declares them', {skip: cc ? false : 'needs a C compiler'}, async () => {
	const {mkdtemp, rm} = await import('node:fs/promises')
	const {join} = await import('node:path')
	const os = await import('node:os')
	const dir = await mkdtemp(join(os.tmpdir(), 'mac-stub-'))
	try {
		const lib = join(dir, 'stub.so')
		const built = spawnSync('cc', ['-shared', '-fPIC', '-o', lib, STUB_SRC], {encoding: 'utf8'})
		assert.equal(built.status, 0, built.stderr)
		const r = JSON.parse(
			py(`
lib = ctypes.CDLL(${JSON.stringify(lib)})
for name in ("stub_drawn", "stub_xy", "stub_quality"): getattr(lib, name).restype = ctypes.c_double
for name in ("stub_bitmap", "stub_image"): getattr(lib, name).restype = ctypes.c_size_t
lib.stub_flags.restype = ctypes.c_uint64
lib.stub_clicks.restype = ctypes.c_int64
lib.stub_dict_value.restype = ctypes.c_void_p
lib.stub_set.argtypes = [ctypes.c_double] * 4 + [ctypes.c_int, ctypes.c_int]
cg = m._MacCG(load=lambda name: lib)
out = {"allowed": [cg.screen_allowed(), cg.input_allowed()]}
g = m._MacGrab(cg)
w, h, px = g.grab()
out["frame"] = [w, h, len(px), list(px[(5 * w + 3) * 4:(5 * w + 3) * 4 + 4])]
out["drawn"] = [lib.stub_drawn(i) for i in range(4)]
out["bitmap"] = [lib.stub_bitmap(i) for i in range(3)] + [lib.stub_bitmap_info()]
out["released"] = lib.stub_releases()
jp = m._MacJpeg(cg)
data = jp((w, h, px), 64, 10, 100, 20, 6)
out["jpeg"] = list(data)
out["image"] = [lib.stub_image(i) for i in range(3)] + [[lib.stub_image_px(0, i) for i in range(4)], [lib.stub_image_px(1, i) for i in range(4)]]
out["quality"] = lib.stub_quality()
out["dict"] = [lib.stub_dict_ok(), lib.stub_dict_value() == 0x52 or lib.stub_dict_value() is not None]
out["pools"] = lib.stub_pools()
layout = cg.layout_keys()
out["layout"] = [layout.get("a"), layout.get("q"), layout.get("z"), layout.get("m"), layout.get("1"), layout.get("&"), lib.stub_layout_mods()]
ev = m._MacEvents(cg)
inp = m._MacInput(ev, g.place, layout=layout)
inp.key(True, 0xFFEB)
inp.pointer(1, 100, 50)
out["mouse"] = [lib.stub_last(0), lib.stub_last(1), lib.stub_xy(0), lib.stub_xy(1), lib.stub_clicks(), lib.stub_flags()]
inp.key(True, ord("a"))
out["azerty"] = [lib.stub_last(3), lib.stub_flags()]
inp.key(False, ord("a"))
inp.pointer(0, 100, 50); inp.key(False, 0xFFEB)
inp.key(True, 0x0101F600)
out["text"] = [lib.stub_last(3), lib.stub_last(2), lib.stub_last(4), lib.stub_text(0), lib.stub_text(1)]
inp.pointer(16, 100, 50)
out["scroll"] = [lib.stub_last(5), lib.stub_last(6), lib.stub_scroll(0), lib.stub_scroll(1)]
out["posted"] = lib.stub_posted()
lib.stub_layout(0)
out["nolayout"] = cg.layout_keys()
lib.stub_set(-1920.0, 0.0, 1920.0, 1080.0, 0, 0)
out["denied"] = [cg.screen_allowed(), cg.input_allowed()]
cg.ask()
out["asked"] = [lib.stub_asked(0), lib.stub_asked(1)]
g2 = m._MacGrab(cg)
w2, h2, _ = g2.grab()
out["second"] = [w2, h2, g2.place(0, 0)]
print(json.dumps(out))
`),
		)
		assert.deepEqual(r.allowed, [true, true])
		assert.deepEqual(r.frame, [1440, 900, 1440 * 900 * 4, [3, 5, 7, 0]], 'BGRx, row by row')
		assert.deepEqual(r.drawn, [0, 0, 1440, 900], 'drawn into the picture’s own size')
		assert.deepEqual(r.bitmap, [1440, 900, 1440 * 4, (2 << 12) | 6])
		assert.equal(r.released, 1)
		assert.deepEqual(r.jpeg, [0xff, 0xd8, 0x66, 0x61, 0x6b, 0x65, 0xff, 0xd9], 'ImageIO’s bytes')
		// The JPEG's image starts at pixel (64, 10) and ends at (163, 29), read in place from the picture.
		assert.deepEqual(r.image, [100, 20, 1440 * 4, [64, 10, 7, 0], [163, 29, 7, 0]])
		assert.ok(Math.abs(r.quality - 0.7) < 1e-9)
		assert.deepEqual(r.dict, [1, true])
		assert.equal(r.pools, 0, 'every autorelease pool pushed is popped')
		assert.deepEqual(r.layout.slice(0, 4), [12, 0, 13, 41], 'AZERTY: A is on US Q’s key, Q on US A’s')
		assert.deepEqual(r.layout.slice(4), [18, 18, 7], 'its digits from the Shift layer; the Command, plain and Shift layers all read')
		assert.deepEqual(r.azerty, [12, 0x100000], '⌘A selects all on AZERTY, instead of ⌘Q quitting')
		assert.deepEqual(r.nolayout, {})
		assert.deepEqual(r.mouse, [1, 0, 100.5, 50.5, 1, 0x100000], 'a Command-click at the point under the picture’s pixel')
		assert.deepEqual(r.text, [0, 1, 2, 0xd83d, 0xde00], 'an emoji as its two UTF-16 halves')
		assert.deepEqual(r.scroll, [1, 2, -1, 0], 'down by a line')
		assert.ok(r.posted >= 7)
		assert.deepEqual(r.denied, [false, false])
		assert.deepEqual(r.asked, [1, 1], 'asks for both when neither is allowed')
		assert.deepEqual(r.second, [1920, 1080, [-1919.5, 0.5]])
	} finally {
		await rm(dir, {recursive: true, force: true})
	}
})

test('a viewer that leaves mid-press leaves nothing held on the Mac', () => {
	const log = JSON.parse(
		py(`${INPUT}
inp.key(True, 0xFFEB); inp.key(True, 0xFFE1); inp.key(True, ord("c"))
inp.pointer(1, 5, 5); inp.pointer(1, 9, 9)
del ev.log[:]
inp.release_all()
after = list(ev.log)
inp.release_all()
print(json.dumps({"after": after, "again": ev.log[len(after):], "flags": inp.flags, "mask": inp.mask}))
`),
	)
	assert.deepEqual(log.after, [
		['key', 8, false, 0x120000, null],
		['key', 55, false, 0x20000, null],
		['key', 56, false, 0, null],
		['mouse', 2, 18, 18, 0, 1, 0],
	])
	assert.deepEqual(log.again, [], 'once')
	assert.equal(log.flags, 0)
	assert.equal(log.mask, 0)
})

test('shortcuts follow the Mac’s layout; Option alone types; a non-Latin layout uses QWERTY like macOS', () => {
	const r = JSON.parse(
		py(`${INPUT}
azerty = {"q": 0, "a": 12, "w": 6, "z": 13, "m": 41, ",": 46, "1": 18}
inp.layout = azerty
inp.key(True, 0xFFE3); inp.key(True, ord("a")); inp.key(False, ord("a")); inp.key(False, 0xFFE3)
inp.key(True, 0xFFEB); inp.key(True, ord("z")); inp.key(False, ord("z")); inp.key(True, ord("!")); inp.key(False, ord("!")); inp.key(True, ord("+")); inp.key(False, 0xFFEB)
a = list(ev.log); del ev.log[:]
inp.key(True, 0xFFE9); inp.key(True, ord("@")); inp.key(False, ord("@")); inp.key(False, 0xFFE9)
opt = list(ev.log); del ev.log[:]
inp.layout = {"q": 0, "a": 12}
inp.key(True, 0xFFEB); inp.key(True, ord("1")); inp.key(False, ord("1")); inp.key(True, 0xE9); inp.key(False, 0xE9); inp.key(False, 0xFFEB)
missing = list(ev.log); del ev.log[:]
inp.layout = {"ф": 0, "я": 6}
inp.key(True, 0xFFEB); inp.key(True, ord("c")); inp.key(False, ord("c")); inp.key(False, 0xFFEB)
print(json.dumps({"a": a, "opt": opt, "ru": ev.log, "us_none": m.mac_char_key("c", None), "missing": missing}))
`),
	)
	assert.deepEqual(r.a, [
		['key', 59, true, 0x40000, null],
		['key', 12, true, 0x40000, null],
		['key', 12, false, 0x40000, null],
		['key', 59, false, 0, null],
		['key', 55, true, 0x100000, null],
		['key', 13, true, 0x100000, null],
		['key', 13, false, 0x100000, null],
		['key', 18, true, 0x100000, null],
		['key', 18, false, 0x100000, null],
		['key', 24, true, 0x100000, null],
		['key', 55, false, 0, null],
	])
	assert.deepEqual(r.opt, [
		['key', 58, true, 0x80000, null],
		['key', 0, true, 0, '@'],
		['key', 0, false, 0, '@'],
		['key', 58, false, 0, null],
	], 'Option+@ types @')
	assert.deepEqual(r.ru.slice(1, 2), [['key', 8, true, 0x100000, null]], 'Russian layout: ⌘C on the C key')
	assert.equal(r.us_none, 8)
	assert.deepEqual(r.missing, [
		['key', 55, true, 0x100000, null],
		['key', 18, true, 0x100000, null],
		['key', 18, false, 0x100000, null],
		['key', 55, false, 0, null],
	], '⌘1 on its US key when the layout map lacks it; ⌘é, on no key, is dropped, never sent as key code 0')
})

test('JPEG squares are sharpened once still, even while another part of the screen keeps moving', () => {
	const r = JSON.parse(
		py(`${SCREEN}
s, sent, calls, clock = viewer([7, 16, -26], jpeg=lambda x, y, w, h: b"J" * 50)
s.update(frame(256, 192))
got = []
for i in range(6):
    clock.t += 0.1
    # A spinner in the first square changes every frame.
    s.update(frame(256, 192, spots=[(1, 1, i * 30 + 1)]))
    got.append(rects(sent[-1]))
print(json.dumps({"got": got, "left": len(s.lossy)}))
`),
	)
	assert.deepEqual(r.got[0], [[0, 0, 64, 64, 16]])
	assert.deepEqual(r.got[1], [[0, 0, 64, 64, 16]])
	const later = r.got.slice(2).flat()
	assert.ok(later.some((x) => x[0] === 64 && x[1] === 0 && x[4] === 16), 'the rest is sent exactly, row by row, at 0.3 s')
	assert.ok(later.every((x) => x[4] === 16))
	assert.equal(r.left, 0, 'nothing left blurry')
})

test('closing a viewing lets the child let go first; a child that stops reading ends only that viewing', () => {
	const r = JSON.parse(
		py(`
import tempfile
class WS:
    def send_binary(self, b): pass
class Conn:
    def __init__(self): self.ws, self.msgs = WS(), []
    def send(self, msg): self.msgs.append(msg)
d = tempfile.mkdtemp()
child = "import sys,os,time\\nsys.stderr.write('objc[1]: a warning before ready\\\\n'); sys.stderr.write('ready\\\\n'); sys.stderr.flush()\\nwhile os.read(0, 100): pass\\ntime.sleep(0.05)\\nopen(sys.argv[1], 'a').write('released\\\\n')\\n"
for i in range(8):
    s = m.MacBuiltinScreen(Conn(), 1, argv=[sys.executable, "-c", child, os.path.join(d, "marker")])
    s.begin()
    s.close()
marker = os.path.join(d, "marker")
def count():
    return open(marker).read().count("released") if os.path.exists(marker) else 0
end = time.time() + 10
while time.time() < end and count() < 8:
    time.sleep(0.05)
released = count()
stuck = "import sys,time\\nsys.stderr.write('ready\\\\n'); sys.stderr.flush()\\ntime.sleep(30)\\n"
conn = Conn()
s = m.MacBuiltinScreen(conn, 9, argv=[sys.executable, "-c", stuck])
t = time.time()
for i in range(40):
    s.write(b"x" * 65536)
quick = time.time() - t < 2
time.sleep(0.2)
print(json.dumps({"released": released, "quick": quick, "msgs": conn.msgs}))
`),
	)
	assert.equal(r.released, 8, 'every child read its end of input and let go before stopping')
	assert.equal(r.quick, true, 'writing never waits on the child')
	assert.deepEqual(r.msgs, [{op: 'closed', ch: 9, reason: 'The Mac’s screen stopped answering', code: 1011}])
})

test('Privacy & Security lists a framework Python as "Python", the connector’s own under its name', () => {
	const r = JSON.parse(
		py(`
real = os.path.realpath
m.os.path.realpath = lambda p: p
out = [m.mac_python_place("/opt/homebrew/Cellar/python@3.13/3.13.1/Frameworks/Python.framework/Versions/3.13/bin/python3.13"),
       m.mac_python_place("/Library/Frameworks/Python.framework/Versions/3.12/bin/python3"),
       m.mac_python_place("/Users/chris/.local/share/omarchy-connector/python/bin/python3.12")]
m.os.path.realpath = real
err = m.mac_desktop_kind(builtin=lambda: {"screen": False, "input": False, "error": "AttributeError('CGDisplayCreateImage')"}, has_sharing=lambda: False)
print(json.dumps({"out": out, "err": err, "len": len(m.MAC_CHECK_FAILED.encode())}))
`),
	)
	assert.deepEqual(r.out, [
		['Python', '/opt/homebrew/Cellar/python@3.13/3.13.1/Frameworks/Python.framework/Versions/3.13/Resources/Python.app'],
		['Python', '/Library/Frameworks/Python.framework/Versions/3.12/Resources/Python.app'],
		['python3.12', '/Users/chris/.local/share/omarchy-connector/python/bin/python3.12'],
	])
	assert.deepEqual(r.err, {kind: 'mac', ok: false, why: 'The connector couldn’t check this Mac’s permissions for the desktop. It tries again shortly.'}, 'not “allow Screen Recording”')
	assert.ok(r.len <= 120)
})
