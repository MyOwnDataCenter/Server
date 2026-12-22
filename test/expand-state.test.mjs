import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {test} from 'node:test'

const src = (p) => readFileSync(new URL(`../web/src/${p}`, import.meta.url), 'utf8')

test('Row takes an expanded flag and puts it on the button', () => {
	const s = src('ui.tsx')
	assert.match(s, /expanded\?: boolean/)
	assert.match(s, /<button className="row" onClick=\{onClick\} title=\{title\} disabled=\{disabled\} aria-expanded=\{expanded\}/)
})

test('a backup history row reports whether its results are showing', () => {
	assert.match(src('backups.tsx'), /expanded=\{r\.items\.length \? open : undefined\}/)
})

test('Take snapshot and Back up now report whether their form is open', () => {
	const snaps = src('machines/page/SnapshotsSection.tsx')
	const backups = src('machines/page/BackupsSection.tsx')
	const vm = src('machines/page/VmMachinePage.tsx')
	assert.match(snaps, /aria-expanded=\{taking\}/)
	assert.match(snaps, /setTaking\(\(open\) => !open\)/)
	assert.match(backups, /aria-expanded=\{askNotes \? asking : undefined\}/)
	assert.match(backups, /setAsking\(\(open\) => !open\)/)
	assert.match(vm, /askNotes/)
})
