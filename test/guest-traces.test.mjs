import assert from 'node:assert/strict'
import {access, mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {createConversations} from '../omarchyd/assistant/conversations.mjs'
import {createClips} from '../omarchyd/clips.mjs'
import {clipIsGoneContainer, clipIsGoneGuest, scrubConversation} from '../omarchyd/guest-traces.mjs'
import {createMachines} from '../omarchyd/machines.mjs'
import {createTransfers} from '../omarchyd/transfers.mjs'

const liveIds = new Set(['7f0911e5'])
const liveNames = new Set(['Fedora Server'])

function chat() {
	return {
		id: 'c_173c909b497f',
		userId: 'owner',
		messages: [
			{role: 'user', content: 'What about Alpine Linux and the Omarchy VM?', at: 1},
			{role: 'assistant', toolCalls: [{id: 't1', name: 'machines_list', arguments: '{}'}], content: 'Checking.', at: 2},
			{
				role: 'tool',
				name: 'machines_list',
				toolCallId: 't1',
				content: JSON.stringify([
					{id: '7f0911e5', name: 'Fedora Server', osId: 'fedora', vmid: 100, memoryMb: 2048, diskSizeGb: 20},
					{id: '4619ea7a', name: 'Alpine Linux', osId: 'alpine', vmid: 101, memoryMb: 1024, diskSizeGb: 8},
					{id: '2d5e9e66', name: 'Omarchy', osId: 'omarchy', vmid: 102, memoryMb: 2048, diskSizeGb: 20},
					{id: '1b45eae2', name: 'Fedora Server', osId: 'fedora', vmid: 99, memoryMb: 2048, diskSizeGb: 20},
					{id: 'aabbccdd', name: 'Port only'},
				]),
				at: 3,
			},
			{
				role: 'tool',
				name: 'machines_details',
				toolCallId: 't2',
				content: JSON.stringify({id: '45511735', name: 'Worker', osId: 'debian', memoryMb: 1024, diskSizeGb: 8}),
				at: 4,
			},
			{
				role: 'tool',
				name: 'swarm_list',
				toolCallId: 't3',
				content: JSON.stringify({reported: [
					{id: '605691851ba3', name: 'fedora-server', guestOf: '7f0911e5'},
					{id: '111111111111', name: 'Alpine', guestOf: '4619ea7a'},
					{id: 'aabbccddeeff', name: 'Jules'},
				]}),
				at: 5,
			},
			{
				role: 'tool',
				name: 'swarm_list',
				toolCallId: 't5',
				content: '{"reported":[{"id":"aabbccddeeff","name":"Jules","guestOf":""},{"id":"111111111111","name":"old-vm","guestOf":"c8c871e4"}][cut: 12 more characters]',
				at: 6,
			},
			{
				role: 'tool',
				name: 'usb_list',
				toolCallId: 't4',
				content: JSON.stringify({devices: [
					{id: 'usb-1', name: 'SkyConnect', bound: {kind: 'machine', id: '45511735', name: 'Worker'}},
					{id: 'usb-2', name: 'Keyboard', bound: {kind: 'machine', id: '7f0911e5', name: 'Fedora Server'}},
				]}),
				at: 6,
			},
			{
				role: 'assistant',
				content: [
					'OS: Omarchy',
					'It is running Omarchy OS.',
					'You could try running `omarchy-shell` on this Omarchy system.',
					'Omarchy VM (ID: 2d5e9e66) is stopped.',
					'The Worker machine is currently stopped.',
					'Alpine Linux is shut down.',
					'Fedora Server (7f0911e5) is stopped.',
					'Fedora Server (1b45eae2) was removed.',
					'A disk is mounted at /run/media/joseph/2d5e9e66-9444-43f3-a6c2-05ebdc3356b7.',
					'Jules is online.',
				].join('\n'),
				at: 7,
			},
		],
		summary: {text: 'Alpine Linux, Worker, and Omarchy VM (ID: aec12c44) were here.\nOS: Omarchy', upTo: 6, at: 8},
		actions: [{id: 'a_1234567890ab', title: 'Remove virtual machine “Alpine Linux”', status: 'done'}],
	}
}

test('a saved chat is left as it was written, and the gone names are still reported', () => {
	const row = chat()
	const before = JSON.stringify(row)
	const result = scrubConversation(row, {liveIds, liveNames})
	assert.equal(result.changed, false)
	assert.equal(JSON.stringify(row), before)
	assert.deepEqual(result.names.sort(), ['Alpine', 'Alpine Linux', 'Omarchy', 'Worker'])
	assert.deepEqual(result.ids.sort(), ['1b45eae2', '2d5e9e66', '45511735', '4619ea7a', 'c8c871e4'])
})

test('an assistant reply is not rewritten when the machine it named is gone', () => {
	const row = {
		messages: [
			{role: 'tool', name: 'machines_details', content: JSON.stringify({id: '2978bff3', name: 'Debian Desktop', osId: 'debian', memoryMb: 2048})},
			{role: 'assistant', content: 'Debian Desktop is stopped.', toolCalls: [{id: 't', name: 'machines_stop', arguments: '{}'}]},
			{role: 'assistant', content: 'Debian Desktop is running.'},
		],
		summary: {text: 'Debian Desktop is stopped.', upTo: 1, at: 1},
	}
	const result = scrubConversation(row, {liveIds, liveNames})
	assert.equal(result.changed, false)
	assert.deepEqual(result.names, ['Debian Desktop'])
	assert.equal(row.messages[1].content, 'Debian Desktop is stopped.')
	assert.equal(row.messages[1].toolCalls.length, 1)
	assert.equal(row.messages[2].content, 'Debian Desktop is running.')
	assert.equal(row.summary.text, 'Debian Desktop is stopped.')
	assert.equal(row.summary.upTo, 1)
})

test('a machine clip goes and a clip for a live machine stays', () => {
	assert.equal(clipIsGoneGuest({
		where: 'files',
		label: 'disk',
		preview: '',
		ref: {scope: 'machine', id: '4619ea7a'},
	}, {id: '4619ea7a', keepIds: liveIds}), true)
	assert.equal(clipIsGoneGuest({
		where: 'files',
		label: 'disk',
		preview: '',
		ref: {scope: 'machine', id: 'c8c871e4'},
	}, {keepIds: liveIds}), true)
	assert.equal(clipIsGoneGuest({
		where: 'files',
		label: 'disk',
		preview: '',
		ref: {scope: 'machine', id: '7f0911e5'},
	}, {keepIds: liveIds}), false)
	assert.equal(clipIsGoneGuest({where: 'machine', label: 'Alpine', preview: 'stopped', ref: null}, {name: 'Alpine'}), true)
	assert.equal(clipIsGoneGuest({where: 'machine', label: 'Fedora Server', preview: 'stopped', ref: null}, {name: 'Alpine', names: ['Worker']}), false)
	assert.equal(clipIsGoneGuest({where: 'desktop', label: 'OS: Omarchy', preview: '', ref: null}, {names: ['Omarchy']}), false)
})

test('deleting a virtual machine removes its NixOS share and tells the rest of the server, and a sweep leaves other names', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'om-guest-trace-'))
	const dataDir = join(root, 'data')
	const catalogUrl = join(root, 'catalog.json')
	try {
		await mkdir(join(dataDir, 'machines'), {recursive: true})
		await writeFile(catalogUrl, JSON.stringify({version: 1, images: []}))
		const machine = {
			id: 'abcd1234',
			name: 'Alpine Linux',
			osId: 'alpine',
			cores: 1,
			memoryGb: 1,
			diskSizeGb: 4,
			portForwards: [],
			createdAt: 1,
			layout: {firmware: 'bios', machineType: 'q35', nic: 'virtio', video: 'vga', disks: []},
		}
		await writeFile(join(dataDir, 'machines', 'machines.json'), JSON.stringify({machines: [machine, {...machine, id: '7f0911e5', name: 'Fedora Server'}]}))
		await mkdir(join(dataDir, 'nixos-configs', 'abcd1234'), {recursive: true})
		await mkdir(join(dataDir, 'nixos-configs', '7f0911e5'), {recursive: true})
		await mkdir(join(dataDir, 'nixos-configs', 'eeeeeeee'), {recursive: true})
		await mkdir(join(dataDir, 'nixos-configs', 'nixos-1'), {recursive: true})
		await mkdir(join(dataDir, 'nixos-configs', 'sweep-nixos'), {recursive: true})
		await writeFile(join(root, 'Backups', 'Machines', '100-nixos-server-kept'), 'backup', {recursive: false}).catch(async () => {
			await mkdir(join(root, 'Backups', 'Machines'), {recursive: true})
			await writeFile(join(root, 'Backups', 'Machines', '100-nixos-server-kept'), 'backup')
		})
		const forgotten = []
		let wired = false
		const api = createMachines({
			dataDir,
			catalogUrl,
			fetchImpl: async () => { throw new Error('no network') },
			run: async () => ' Id   Name   State\n',
			kvmDevice: join(root, 'no-kvm'),
			statsIntervalMs: 60_000,
			watchIdleMs: 1,
			connector: {list: async () => [], releaseGuests: async () => 0, releaseAbsentGuests: async () => 0},
			forgetGuests: (info) => (wired ? forgotten.push(info) : false),
		})
		await api.ready
		await api.procedures['machines.list'].run()
		await access(join(dataDir, 'nixos-configs', 'eeeeeeee'))
		wired = true
		await api.procedures['machines.list'].run()
		await assert.rejects(() => access(join(dataDir, 'nixos-configs', 'eeeeeeee')))
		await access(join(dataDir, 'nixos-configs', 'abcd1234'))
		await access(join(dataDir, 'nixos-configs', '7f0911e5'))
		await access(join(dataDir, 'nixos-configs', 'nixos-1'))
		await access(join(dataDir, 'nixos-configs', 'sweep-nixos'))
		assert.equal(forgotten.length, 1)
		await api.procedures['machines.uninstall'].run({id: 'abcd1234'})
		await assert.rejects(() => access(join(dataDir, 'nixos-configs', 'abcd1234')))
		await access(join(dataDir, 'nixos-configs', '7f0911e5'))
		await access(join(dataDir, 'nixos-configs', 'nixos-1'))
		assert.equal(await readFile(join(root, 'Backups', 'Machines', '100-nixos-server-kept'), 'utf8'), 'backup')
		const last = forgotten.at(-1)
		assert.equal(last.id, 'abcd1234')
		assert.equal(last.name, 'Alpine Linux')
		assert.equal(last.liveIds.has('7f0911e5'), true)
		assert.equal(last.liveIds.has('abcd1234'), false)
		assert.equal(last.liveNames.has('Fedora Server'), true)
		const saved = JSON.parse(await readFile(join(dataDir, 'machines', 'machines.json'), 'utf8'))
		assert.deepEqual(saved.machines.map((row) => row.id), ['7f0911e5'])
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('chats, clips, and finished guest transfers forget a deleted machine and leave a running copy', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'om-forget-'))
	const dataDir = join(root, 'data')
	try {
		const conversations = createConversations({dataDir, now: () => 10})
		const row = chat()
		await mkdir(join(dataDir, 'assistant', 'conversations'), {recursive: true})
		await writeFile(join(dataDir, 'assistant', 'conversations', 'c_173c909b497f.json'), JSON.stringify(row))
		await writeFile(join(dataDir, 'assistant', 'conversations', 'c_aaaaaaaaaaaa.json'), JSON.stringify({
			id: 'c_aaaaaaaaaaaa',
			userId: 'owner',
			messages: [
				{role: 'user', content: 'What about Alpine Linux?', at: 1},
				{role: 'assistant', content: 'Alpine Linux is shut down.', at: 2},
				{role: 'tool', name: 'machines_create', toolCallId: 't9', content: JSON.stringify({id: '45511735'}), at: 3},
				{role: 'assistant', content: 'Start it with machines_start(id: "45511735").', at: 4},
			],
		}))
		const clips = createClips({dataDir})
		const book = join(dataDir, 'clips', 'owner')
		await mkdir(book, {recursive: true})
		await writeFile(join(book, 'aaaaaaaaaaaaaaaa.blob'), '{"gone":true}')
		await writeFile(join(book, 'book.json'), JSON.stringify({clips: [
			{id: 'aaaaaaaaaaaaaaaa', kind: 'stats', at: 1, label: 'Alpine Linux', where: 'machine', name: 'alpine.json', preview: 'stopped', bytes: 12},
			{id: 'bbbbbbbbbbbbbbbb', kind: 'stats', at: 2, label: 'Fedora Server', where: 'machine', name: 'fedora.json', preview: 'stopped', bytes: 12},
			{id: 'cccccccccccccccc', kind: 'text', at: 3, label: 'OS: Omarchy', where: 'desktop', name: 'note.txt', preview: 'OS: Omarchy', bytes: 12},
			{id: 'dddddddddddddddd', kind: 'file', at: 4, label: 'disk', where: 'files', name: 'disk.qcow2', preview: '', ref: {scope: 'machine', id: '4619ea7a', path: 'disk.qcow2'}},
			{id: 'eeeeeeeeeeeeeeee', kind: 'file', at: 5, label: 'live', where: 'files', name: 'live.qcow2', preview: '', ref: {scope: 'machine', id: '7f0911e5', path: 'disk.qcow2'}},
		]}))
		const transfers = createTransfers({dataDir, now: () => 10})
		await mkdir(join(dataDir, 'transfers'), {recursive: true})
		await writeFile(join(dataDir, 'transfers', 'owner.json'), JSON.stringify({jobs: [
			{id: '1111111111111111', at: 1, state: 'done', kind: 'guest', name: 'Alpine Linux', items: []},
			{id: '2222222222222222', at: 2, state: 'running', kind: 'guest', name: 'Alpine Linux', items: []},
			{id: '3333333333333333', at: 3, state: 'done', kind: 'guest', name: 'Fedora Server', items: []},
			{id: '4444444444444444', at: 4, state: 'done', kind: 'guest', name: 'debian-1', items: []},
			{id: '5555555555555555', at: 5, state: 'paused', kind: 'clip', name: 'ubuntu-1', items: [{state: 'failed'}]},
		]}))
		const chats = await conversations.scrubGuests({liveIds, liveNames})
		assert.equal(chats.files, 0)
		assert.ok(chats.names.includes('Alpine Linux'))
		assert.equal(chats.names.includes('Fedora Server'), false)
		const savedChat = JSON.parse(await readFile(join(dataDir, 'assistant', 'conversations', 'c_173c909b497f.json'), 'utf8'))
		assert.match(savedChat.messages[0].content, /Alpine Linux/)
		assert.match(savedChat.messages.find((message) => message.role === 'assistant' && !message.toolCalls).content, /Alpine Linux/)
		assert.match(savedChat.messages.find((message) => message.role === 'assistant' && !message.toolCalls).content, /OS: Omarchy/)
		const other = JSON.parse(await readFile(join(dataDir, 'assistant', 'conversations', 'c_aaaaaaaaaaaa.json'), 'utf8'))
		assert.match(other.messages[0].content, /Alpine Linux/)
		assert.match(other.messages[1].content, /Alpine Linux is shut down/)
		assert.match(other.messages[2].content, /45511735/)
		assert.match(other.messages[3].content, /45511735/)
		const removedClips = await clips.forgetGuestMachines({id: '4619ea7a', name: 'Alpine Linux', names: chats.names, keepIds: liveIds})
		assert.equal(removedClips >= 2, true)
		const keptClips = JSON.parse(await readFile(join(book, 'book.json'), 'utf8')).clips.map((clip) => clip.id)
		assert.deepEqual(keptClips.sort(), ['bbbbbbbbbbbbbbbb', 'cccccccccccccccc', 'eeeeeeeeeeeeeeee'])
		await assert.rejects(() => access(join(book, 'aaaaaaaaaaaaaaaa.blob')))
		assert.equal(await transfers.forgetGuest('Alpine Linux'), 1)
		const jobs = JSON.parse(await readFile(join(dataDir, 'transfers', 'owner.json'), 'utf8')).jobs
		assert.deepEqual(jobs.map((job) => job.id), ['2222222222222222', '3333333333333333', '4444444444444444', '5555555555555555'])
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('deleted system containers leave the assistant notes, and live ones and ordinary words stay', () => {
	const row = {
		messages: [
			{role: 'user', content: 'What about nixos-1?', at: 1},
			{role: 'assistant', toolCalls: [{id: 't', name: 'containers_list', arguments: '{}'}], content: 'Checking the containers.', at: 2},
			{role: 'tool', name: 'containers_list', toolCallId: 't', content: JSON.stringify([
				{name: 'debian-1', status: 'running'},
				{name: 'nixos-1', status: 'stopped'},
				{name: 'web', status: 'stopped'},
				{name: 'abcd1234', status: 'stopped'},
			])},
			{role: 'tool', name: 'swarm_list', toolCallId: 's', content: JSON.stringify([
				{id: 'j', name: 'Jules', containerOf: ''},
				{id: 'n', name: 'old', containerOf: 'nixos-1'},
				{id: 'd', name: 'deb', containerOf: 'debian-1'},
			])},
			{role: 'assistant', content: 'nixos-1 is a container.\nOS: Debian\nThe web container is stopped.\nI use the web every day.\ndebian-1 is running.\nabcd1234 is a container.', at: 3},
		],
		actions: [{id: 'a_1234567890ab', title: 'Delete container “nixos-1”', status: 'done'}],
		summary: {text: 'nixos-1 was here.\ndebian-1 is a container.\nOS: Omarchy', upTo: 3, at: 4},
	}
	const kept = scrubConversation(structuredClone(row), {liveIds, liveNames})
	assert.equal(kept.changed, false)
	const liveContainers = new Set(['debian-1', 'ubuntu-1'])
	const result = scrubConversation(row, {
		liveContainers,
		liveVmIds: new Set(['abcd1234']),
		liveNames: new Set(['Fedora Server', 'debian-1', 'ubuntu-1']),
	})
	assert.equal(result.changed, false)
	assert.deepEqual(result.containers.sort(), ['nixos-1', 'web'])
	const listed = JSON.parse(row.messages[2].content)
	assert.deepEqual(listed.map((item) => item.name), ['debian-1', 'nixos-1', 'web', 'abcd1234'])
	const swarm = JSON.parse(row.messages[3].content)
	assert.deepEqual(swarm.map((item) => item.containerOf), ['', 'nixos-1', 'debian-1'])
	assert.match(row.messages[4].content, /nixos-1 is a container/)
	assert.match(row.messages[4].content, /The web container is stopped/)
	assert.match(row.messages[4].content, /OS: Debian/)
	assert.match(row.summary.text, /nixos-1 was here/)
	assert.match(row.actions[0].title, /nixos-1/)
	const only = {
		messages: [
			{role: 'tool', name: 'containers_list', content: JSON.stringify([{name: 'nixos-1', status: 'stopped'}, {name: 'alpine-1', status: 'stopped'}])},
			{role: 'assistant', content: 'alpine-1 is a container.\nnixos-1 is a container.'},
		],
	}
	const onlyResult = scrubConversation(only, {onlyContainers: new Set(['nixos-1']), liveContainers: new Set(['debian-1'])})
	assert.deepEqual(onlyResult.containers, ['nixos-1'])
	assert.match(only.messages[0].content, /nixos-1/)
	assert.match(only.messages[1].content, /alpine-1 is a container/)
	const elsewhere = {messages: [{role: 'assistant', content: 'alpine-1 is a container.\nOS: Omarchy'}]}
	scrubConversation(elsewhere, {liveContainers})
	assert.match(elsewhere.messages[0].content, /alpine-1 is a container/)
	assert.match(elsewhere.messages[0].content, /OS: Omarchy/)
	assert.equal(clipIsGoneContainer({ref: {scope: 'container', container: 'debian-1'}, where: 'container'}, {keepNames: liveContainers}), false)
	assert.equal(clipIsGoneContainer({ref: {scope: 'container', container: 'nixos-1'}, where: 'container'}, {keepNames: liveContainers}), true)
	assert.equal(clipIsGoneContainer({where: 'container', label: 'log', preview: 'nixos-1 today'}, {names: ['nixos-1']}), true)
	assert.equal(clipIsGoneContainer({where: 'desktop', label: 'OS: Omarchy', preview: 'debian-1'}, {names: ['debian-1']}), false)
})
