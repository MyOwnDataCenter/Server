import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {test} from 'node:test'

const s = ['OptionsPanel.tsx', 'MonitorPanel.tsx', 'SummaryPanel.tsx'].map((name) => readFileSync(new URL(`../web/src/machines/${name}`, import.meta.url), 'utf8')).join('\n') + readFileSync(new URL('../web/src/machines/page/OptionsSection.tsx', import.meta.url), 'utf8')

test('each boot order checkbox is named after its device', () => {
	assert.match(s, /role="checkbox" aria-checked=\{x\.on\} aria-label=\{bootName\(d, x\.id\)\}/)
})

test('the QEMU monitor command box has a label', () => {
	assert.match(s, /aria-label="QEMU monitor command"/)
})

test('the machine notes box has a label', () => {
	// The visible label names it; a second aria-label would override it.
	assert.match(s, /<label htmlFor=\{`\$\{uid\}options-notes`\}>Notes<\/label>/)
	assert.match(s, /<textarea id=\{`\$\{uid\}options-notes`\} (?!aria-label)/)
})
