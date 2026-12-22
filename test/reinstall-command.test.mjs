import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {test} from 'node:test'

const settings = readFileSync(new URL('../web/src/screens/Settings.tsx', import.meta.url), 'utf8')
const row = readFileSync(new URL('../web/src/ReinstallCommand.tsx', import.meta.url), 'utf8')

test('Software update keeps Reinstall next to Check and Update', () => {
	const group = settings.match(/<Group title="Software update">[\s\S]*?<\/Group>/)?.[0]
	assert.ok(group, 'Software update group not found')
	const update = group.search(/>\s*Update\s*</)
	const check = group.search(/>\s*Check\s*</)
	const reinstall = group.indexOf('<ReinstallRow')
	assert.ok(update > 0 && check > update, 'Check and Update stay in Software update')
	assert.ok(reinstall > check, 'Reinstall sits with Check and Update')
	assert.equal(group.includes('Pre-release Cloud Connect'), false)
})

test('Reinstall shows the server command so it can be copied without the terminal', () => {
	assert.match(row, /system\.installerStatus/)
	assert.equal(row.includes('curl -fsSL'), false, 'the page does not invent the installer command')
	assert.match(row, /className="installer-command"/)
	assert.match(row, /className="btn primary block"/)
	const copyAt = row.indexOf('Copy command')
	const openAt = row.indexOf('Open in Terminal')
	assert.ok(copyAt > 0 && openAt > copyAt, 'Copy stays available ahead of opening the terminal')
	assert.match(row, /already running/)
	assert.equal(/openTerminalWith\(command\)[\s\S]{0,80}setOpen\(false\)/.test(row), false, 'opening the terminal leaves the command on screen')
})
