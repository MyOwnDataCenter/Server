// A phone types "%" as the 5 key plus a Shift bit, not as a separate Shift key.
// The virtual keyboard reads the modifier mask at the moment the key goes down, so the
// mask has to be sent first. Key first types 5.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {dirname, join} from 'node:path'
import {test} from 'node:test'
import {fileURLToPath} from 'node:url'

const STREAM_PY = join(dirname(fileURLToPath(import.meta.url)), '..', 'omarchyd', 'hypr-stream.py')

test('a shifted scancode sets the modifier mask before the key', () => {
	const out = execFileSync('python3', ['-c', `
import importlib.util
spec = importlib.util.spec_from_file_location("hs", ${JSON.stringify(STREAM_PY)})
hs = importlib.util.module_from_spec(spec)
spec.loader.exec_module(hs)

class Fake:
    def __init__(self):
        self.sent = []
        self.n = 1
    def bind(self, name, ver):
        return 1, ver
    def alloc_id(self):
        self.n += 1
        return self.n
    def send(self, obj, opcode, payload=b"", fds=None):
        self.sent.append((obj, opcode, payload))

wl = Fake()
inj = hs.InputInjector(wl, 1, "output", "")
kbd = inj.kbd_id
start = len(wl.sent)
inj.handle({"type": "key", "code": 6, "down": True, "mods": 1})
ops = [(op, payload) for obj, op, payload in wl.sent[start:] if obj == kbd]
# opcode 2 is modifiers, opcode 1 is the key
assert [op for op, _ in ops] == [2, 1], ops
mods = int.from_bytes(ops[0][1][:4], "little")
assert mods == 1, mods
`], {encoding: 'utf8'})
	assert.equal(out, '')
})
