import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createRequire} from 'node:module'
import {fileURLToPath} from 'node:url'
import {test} from 'node:test'

const require = createRequire(import.meta.url)
const ZRLE = require('@novnc/novnc/lib/decoders/zrle.js').default
const agent = fileURLToPath(new URL('../connector/agent.py', import.meta.url))

const PY = `
import importlib.util, json, os, random, sys, zlib
spec = importlib.util.spec_from_file_location("agent", sys.argv[1]); a = importlib.util.module_from_spec(spec); spec.loader.exec_module(a)
random.seed(7)
w, h = 150, 70
px = bytearray(random.getrandbits(8) for _ in range(w * h * 4))
for i in range(3, len(px), 4): px[i] = 0
for y in range(64):
    for x in range(64, 128):
        i = (y * w + x) * 4; px[i:i + 4] = bytes([10, 20, 30, 0])
z = zlib.compressobj(6); out = []
for r in a.changed_tiles(None, bytes(px), w, h): out.append({"rect": r, "bytes": a.zrle_rect(z, bytes(px), w * 4, *r, True)[12:].hex()})
px2 = bytearray(px); px2[0:4] = bytes([1, 2, 3, 0])
for r in a.changed_tiles(bytes(px), bytes(px2), w, h): out.append({"rect": r, "bytes": a.zrle_rect(z, bytes(px2), w * 4, *r, True)[12:].hex()})
exp = [[px2[(y * w + x) * 4 + 2], px2[(y * w + x) * 4 + 1], px2[(y * w + x) * 4]] for y in range(h) for x in range(w)]
print(json.dumps({"w": w, "h": h, "rects": out, "exp": exp}))
`

test('noVNC draws exactly the picture the Windows connector packed', () => {
	const d = JSON.parse(execFileSync('python3', ['-c', PY, agent], {maxBuffer: 64 * 1024 * 1024}))
	const fb = new Uint8Array(d.w * d.h * 3)
	const put = (x, y, rgb) => fb.set(rgb, (y * d.w + x) * 3)
	const display = {
		blitImage(x, y, w, h, a) {
			for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) put(x + i, y + j, a.subarray((j * w + i) * 4, (j * w + i) * 4 + 3))
		},
		fillRect(x, y, w, h, c) {
			for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) put(x + i, y + j, c)
		},
	}
	const dec = new ZRLE()
	assert.equal(d.rects.length, 3, 'two rows of squares, then the one square that changed')
	for (const r of d.rects) {
		const buf = Buffer.from(r.bytes, 'hex')
		let at = 0
		const sock = {
			rQwait: (_m, n) => buf.length - at < n,
			rQshift32() {
				at += 4
				return buf.readUInt32BE(at - 4)
			},
			rQshiftBytes(n) {
				at += n
				return new Uint8Array(buf.subarray(at - n, at))
			},
		}
		const [x, y, w, h] = r.rect
		assert.equal(dec.decodeRect(x, y, w, h, sock, display, 24), true)
		assert.equal(at, buf.length, 'nothing left over')
	}
	let wrong = 0
	d.exp.forEach((c, i) => {
		if (fb[i * 3] !== c[0] || fb[i * 3 + 1] !== c[1] || fb[i * 3 + 2] !== c[2]) wrong++
	})
	assert.equal(wrong, 0)
})
