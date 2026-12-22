import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {test} from 'node:test'

const lines = readFileSync(new URL('../web/src/machines/HistoryPanel.tsx', import.meta.url), 'utf8').split('\n')
const indent = (l) => l.match(/^\t*/)[0]

test('every mx-tr row is a row and its direct children are cells or column headers', () => {
	let rows = 0
	lines.forEach((l, i) => {
		if (!/<div className=(\{`|")mx-tr/.test(l)) return
		rows++
		assert.match(l, /role="row"/, `row without role: ${l.trim()}`)
		const ind = indent(l)
		if (l.includes('</div>')) return
		for (let j = i + 1; lines[j] !== `${ind}</div>`; j++) {
			if (!lines[j].startsWith(`${ind}\t<span`)) continue
			assert.match(lines[j], /^\t*<span role="(cell|columnheader)"/, `child without cell role: ${lines[j].trim()}`)
		}
	})
	assert.equal(rows, 3)
})

test('backup and snapshot buttons say which one they act on', () => {
	const backups = readFileSync(new URL('../web/src/machines/page/BackupsSection.tsx', import.meta.url), 'utf8')
	const snaps = readFileSync(new URL('../web/src/machines/page/SnapshotsSection.tsx', import.meta.url), 'utf8')
	assert.match(backups, /aria-label=\{`Restore the backup from \$\{row\.date\}`\}/)
	assert.match(backups, /aria-label=\{`Delete the backup from \$\{row\.date\}`\}/)
	assert.match(snaps, /aria-label=\{`Delete \$\{label\}`\}/)
	assert.match(snaps, /actions\(row\.name, \(\) => onRestore\(row\.name\), \(\) => onDelete\(row\.name\)\)/)
})
