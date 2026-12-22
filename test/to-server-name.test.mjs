import assert from 'node:assert/strict'
import {test} from 'node:test'

import {fromMachineFolder, nextCopyName} from '../omarchyd/toServerName.mjs'

test('the folder is Downloads/From the machine name', () => {
	assert.equal(fromMachineFolder('Kitchen'), '/Home/Downloads/From Kitchen')
	assert.equal(fromMachineFolder('  Kitchen  '), '/Home/Downloads/From Kitchen')
})

test('a machine name is made safe the way a folder name is: no slash, no leading dot, not empty', () => {
	assert.equal(fromMachineFolder('a/b'), '/Home/Downloads/From a_b')
	assert.equal(fromMachineFolder('a\\b'), '/Home/Downloads/From a_b')
	assert.equal(fromMachineFolder('a\0b'), '/Home/Downloads/From ab')
	assert.equal(fromMachineFolder('.hidden'), '/Home/Downloads/From hidden')
	assert.equal(fromMachineFolder('..secret'), '/Home/Downloads/From secret')
	for (const name of ['', '   ', '.', '..', '...']) {
		const folder = fromMachineFolder(name)
		const leaf = folder.split('/').pop()
		assert.equal(folder.startsWith('/Home/Downloads/'), true, name)
		assert.equal(leaf.includes('/'), false)
		assert.equal(leaf.startsWith('.'), false)
		assert.equal(leaf.length > 'From '.length, true, name)
	}
	const long = fromMachineFolder(`Kitchen ${'x'.repeat(400)}`)
	assert.ok(Buffer.byteLength(long.split('/').pop()) <= 255)
})

test('the first copy keeps the name, and the next is name (copy 1) then name (copy 2)', () => {
	assert.equal(nextCopyName('report.pdf', []), 'report.pdf')
	assert.equal(nextCopyName('report.pdf', ['report (copy 1).pdf']), 'report.pdf')
	assert.equal(nextCopyName('report.pdf', ['report.pdf']), 'report (copy 1).pdf')
	assert.equal(nextCopyName('report.pdf', ['report.pdf', 'report (copy 1).pdf']), 'report (copy 2).pdf')
	assert.equal(nextCopyName('report.pdf', new Set(['report.pdf', 'report (copy 2).pdf'])), 'report (copy 1).pdf')
})

test('a folder takes the suffix on the whole name, and a file keeps its extension', () => {
	assert.equal(nextCopyName('Photos', ['Photos'], true), 'Photos (copy 1)')
	assert.equal(nextCopyName('My.Folder', ['My.Folder'], true), 'My.Folder (copy 1)')
	assert.equal(nextCopyName('archive.tar.gz', ['archive.tar.gz']), 'archive.tar (copy 1).gz')
	assert.equal(nextCopyName('Dr. Smith', ['Dr. Smith']), 'Dr. Smith (copy 1)')
})
