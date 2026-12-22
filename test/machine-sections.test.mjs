import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {test} from 'node:test'

import {autostartHint, filesEmpty, snapshotFootnote} from '../web/src/machines/page/sections.ts'

const src = (name) => readFileSync(new URL(`../web/src/machines/page/${name}`, import.meta.url), 'utf8')

test('section rules name the empty files line, the snapshot footnote, and the autostart hint', () => {
	assert.equal(filesEmpty('web'), 'Start web to see its files.')
	assert.equal(snapshotFootnote('vm'), 'Snapshots are kept inside the machine’s disks (qcow2). UEFI settings aren’t part of a snapshot.')
	assert.equal(snapshotFootnote('container'), null)
	assert.equal(snapshotFootnote('server'), null)
	assert.equal(snapshotFootnote('computer'), null)
	assert.equal(autostartHint('vm'), 'Lower numbers start first.')
	assert.equal(autostartHint('container'), 'Higher numbers start first and shut down last.')
	assert.equal(autostartHint('server'), null)
	assert.equal(autostartHint('computer'), null)
})

test('files, snapshots, and backups sections stay free of engine clients', () => {
	const files = src('FilesSection.tsx')
	const snaps = src('SnapshotsSection.tsx')
	const backups = src('BackupsSection.tsx')
	assert.match(files, /filesEmpty/)
	assert.match(snaps, /Restore/)
	assert.equal(snaps.includes('Rollback'), false)
	assert.match(backups, /Back up now/)
	assert.match(backups, /Folder backups/)
	for (const file of [files, snaps, backups]) {
		assert.equal(file.includes('containers/'), false)
		assert.equal(file.includes('machines/api'), false)
	}
})

test('the virtual-machine snapshot confirm says Restore, and a busy container cannot restore or delete a backup', () => {
	const vm = readFileSync(new URL('../web/src/machines/page/VmMachinePage.tsx', import.meta.url), 'utf8')
	assert.match(vm, /confirm: 'Restore'/)
	assert.equal(vm.includes('Roll back'), false)
	assert.match(vm, /machines\.revertSnapshot/)
	const backups = src('BackupsSection.tsx')
	assert.match(backups, /rowLocked = pending/)
	assert.match(backups, /disabled=\{rowLocked\}[\s\S]{0,80}Restore the backup/)
	assert.match(backups, /disabled=\{rowLocked\}[\s\S]{0,80}Delete the backup/)
	const container = readFileSync(new URL('../web/src/containers/ContainerDetail.tsx', import.meta.url), 'utf8')
	assert.match(container, /rowLocked=\{busy\}/)
	assert.match(container, /disabled=\{!!nameProblemOf\(as, taken\) \|\| busy\}/)
	assert.equal(vm.includes('rowLocked'), false)
})

test('a virtual machine and a container render the shared sections', () => {
	const vm = readFileSync(new URL('../web/src/machines/page/VmMachinePage.tsx', import.meta.url), 'utf8')
	const container = readFileSync(new URL('../web/src/containers/ContainerDetail.tsx', import.meta.url), 'utf8')
	for (const name of ['FilesSection', 'SnapshotsSection', 'BackupsSection', 'OptionsSection']) {
		assert.match(vm, new RegExp(name))
		assert.match(container, new RegExp(name))
	}
	assert.equal(vm.includes('<OptionsPanel'), false)
	const hardware = readFileSync(new URL('../web/src/machines/HardwarePanel.tsx', import.meta.url), 'utf8')
	for (const label of ['QEMU Guest Agent', 'Use tablet for pointer', 'ACPI support', 'KVM hardware virtualization', 'Boot menu']) {
		assert.match(hardware, new RegExp(label))
		assert.equal(vm.includes(label), false)
	}
})

test('options uses one order and the shared labels', () => {
	const src = readFileSync(new URL('../web/src/machines/page/OptionsSection.tsx', import.meta.url), 'utf8')
	assert.match(src, /Start at boot/)
	assert.match(src, /Signing in/)
	assert.match(src, /Root password/)
	assert.match(src, /Protect from deleting/)
	assert.match(src, /Clone/)
	assert.match(src, /Move to…/)
	assert.equal(src.includes('Start when the server starts'), false)
	const notesAt = src.indexOf('title="Notes"')
	const bootAt = src.indexOf('title="Start at boot"')
	const signAt = src.indexOf('title="Signing in"')
	const protectAt = src.indexOf('title="Protection"')
	const copiesAt = src.indexOf('title="Copies"')
	const deleteAt = src.indexOf('title="Delete"')
	assert.ok(notesAt !== -1 && bootAt > notesAt && signAt > bootAt && protectAt > signAt && copiesAt > protectAt && deleteAt > copiesAt)
	const copies = src.slice(copiesAt, deleteAt)
	assert.ok(copies.indexOf('Clone') < copies.indexOf('Move to…'))
	assert.ok(copies.indexOf('Move to…') < copies.indexOf('Save as template'))
	assert.match(src, /btn danger/)
	assert.match(src, /notes\.tags === 'string'|typeof notes\.tags === 'string'/)
	assert.match(src, /autostart\.on &&/)
	assert.match(src, /placeholder=\{notes\.placeholder\}/)
	assert.match(src, /notes\.tagsHint/)
	assert.match(src, /autostart\.orderHint/)
	assert.match(src, /autostart\.delayLabel/)
	assert.match(src, /sub=\{copies\.cloneSub\}/)
	assert.match(src, /footer=\{autostart\.hint\}/)
})

test('option hints stay on the page that shows them', () => {
	const vm = readFileSync(new URL('../web/src/machines/page/VmMachinePage.tsx', import.meta.url), 'utf8')
	const container = readFileSync(new URL('../web/src/containers/ContainerDetail.tsx', import.meta.url), 'utf8')
	assert.match(container, /What it’s for, how to reach it…/)
	assert.match(container, /Short words, separated by commas\. The Machines search finds them\./)
	assert.match(vm, /No notes yet\. Write down what this machine is for, logins, or anything else worth remembering\./)
	assert.equal(vm.includes('What it’s for, how to reach it…'), false)
	assert.equal(container.includes('No notes yet.'), false)
	assert.match(container, /A new container that starts as an exact copy/)
	assert.match(container, /Run this container on another computer/)
	assert.match(container, /Appears under Your templates when you make a new container\./)
	assert.equal(vm.includes('A new container that starts as an exact copy'), false)
	assert.equal(vm.includes('Run this container on another computer'), false)
	assert.match(vm, /Delay after \(seconds\)/)
	assert.match(container, /Delay \(s\)/)
	assert.match(vm, /empty for any/)
	assert.equal(container.includes('empty for any'), false)
	assert.equal(container.includes('empty means any'), false)
	assert.match(vm, /Prevents deleting this machine until it’s turned off\./)
})
