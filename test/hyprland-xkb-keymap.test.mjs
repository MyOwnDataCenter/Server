import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {readFileSync} from 'node:fs'
import {describe, test} from 'node:test'

const RAIL_C_PATH = new URL('../omarchyd/hypr-rail-capture.c', import.meta.url)
const STREAM_PY_PATH = new URL('../omarchyd/hypr-stream.py', import.meta.url)

function extractCKeymap() {
	const src = readFileSync(RAIL_C_PATH, 'utf8')
	const match = src.match(/static const char \*US_XKB_KEYMAP =\n([\s\S]*?);\n/)
	assert.ok(match, 'expected US_XKB_KEYMAP in hypr-rail-capture.c')
	let out = ''
	for (const m of match[1].matchAll(/"((?:\\.|[^"\\])*)"/g)) {
		out += m[1].replace(/\\n/g, '\n').replace(/\\"/g, '"')
	}
	assert.ok(out.length > 0, 'expected non-empty C keymap')
	return out
}

function extractPyKeymap() {
	const src = readFileSync(STREAM_PY_PATH, 'utf8')
	const match = src.match(/US_XKB_KEYMAP = r"""([\s\S]*?)"""/)
	assert.ok(match, 'expected US_XKB_KEYMAP in hypr-stream.py')
	return match[1]
}

const KEYMAPS = [
	['hypr-rail-capture.c', extractCKeymap],
	['hypr-stream.py', extractPyKeymap],
]

describe('Hyprland virtual keyboard US_XKB_KEYMAP', () => {
	test('declares Caps Lock indicator in xkb_keycodes and xkb_compatibility in both backends', () => {
		for (const [name, load] of KEYMAPS) {
			const km = load()
			const keycodes = km.match(/xkb_keycodes\s+"[^"]*"\s*\{([\s\S]*?)\};/)
			const compat = km.match(/xkb_compatibility\s+"[^"]*"\s*\{([\s\S]*?)\n\};/)
			assert.ok(keycodes, `${name}: missing xkb_keycodes section`)
			assert.ok(compat, `${name}: missing xkb_compatibility section`)
			assert.match(keycodes[1], /indicator\s+1\s*=\s*"Caps Lock"\s*;/, `${name}: missing Caps Lock indicator declaration`)
			assert.match(compat[1], /indicator\s+"Caps Lock"\s*\{[^}]*modifiers\s*=\s*Lock\s*;/, `${name}: missing Caps Lock indicator Lock mapping`)
		}
	})

	test('compiles with xkbcomp into XKM containing XkmIndicators (section type 3)', (t) => {
		try {
			execFileSync('xkbcomp', ['-version'], {stdio: 'ignore'})
		} catch {
			t.skip('xkbcomp not present on this host')
			return
		}

		for (const [name, load] of KEYMAPS) {
			const km = load()
			const buf = execFileSync('xkbcomp', ['-w', '1', '-xkm', '-', '-'], {input: km})
			assert.ok(buf.length >= 12, `${name}: XKM output too short`)
			const present = buf.readUInt16LE(8)
			assert.notEqual(present & 0x0008, 0, `${name}: XkmIndicatorsMask missing from XKM header present=0x${present.toString(16)}`)

			const numToc = buf[7]
			assert.ok(buf.length >= 12 + numToc * 8, `${name}: truncated XKM TOC`)
			let hasIndicatorsSection = false
			for (let i = 0; i < numToc; i++) {
				const type = buf.readUInt16LE(12 + i * 8)
				if (type === 3) {
					hasIndicatorsSection = true
					break
				}
			}
			assert.ok(hasIndicatorsSection, `${name}: XKM TOC missing XkmIndicatorsIndex (type 3)`)
		}
	})
})
