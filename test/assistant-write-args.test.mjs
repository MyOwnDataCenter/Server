import assert from 'node:assert/strict'
import {mkdtemp, readFile, rm} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {createAssistant} from '../omarchyd/assistant.mjs'
import {WRITE_TOOLS} from '../omarchyd/assistant/tools.mjs'

const sse = (text) => ({ok: true, status: 200, text: async () => text, body: (async function* () { yield text })()})
const toolSse = (name, args) => sse(`data: ${JSON.stringify({choices: [{delta: {tool_calls: [{index: 0, id: 'call_1', function: {name, arguments: JSON.stringify(args)}}]}}]})}\n\ndata: [DONE]\n\n`)
const textSse = (text) => sse(`data: ${JSON.stringify({choices: [{delta: {content: text}}]})}\n\ndata: [DONE]\n\n`)

async function run(name, args) {
	const dataDir = await mkdtemp(join(os.tmpdir(), 'awa-'))
	try {
		let calls = 0
		const fetchImpl = async () => (calls++ === 0 ? toolSse(name, args) : textSse('Sorry, which one?'))
		const accounts = {getUser: (userId) => (userId === 'owner' ? {userId, role: 'owner'} : null)}
		const asst = createAssistant({dataDir, accounts, now: () => 50, fetchImpl, runProcedure: async () => null})
		await asst.keys.add({userId: 'owner', role: 'owner'}, {name: 'k', provider: 'spacexai', apiKey: 'xai-secret-abcd', model: 'grok-4.7'})
		const events = []
		await asst.runTurn({userId: 'owner', role: 'owner', message: 'do it', emit: (e) => events.push(e)})
		return events
	} finally {
		await rm(dataDir, {recursive: true, force: true})
	}
}

test('a write tool called without its target, or with the wrong type, makes no Approve card', async () => {
	for (const [name, args] of [
		['apps_start', {}],
		['apps_stop', {appId: 5}],
		['machines_start', {}],
		['machines_updateSettings', {id: 'abcd1234', portForwards: 'x'}],
		['swarm_action', {id: 'x', name: 'format-disk'}],
		['usb_attach', {deviceId: 'usb-1'}],
	]) {
		const events = await run(name, args)
		assert.equal(events.some((e) => e.event === 'action'), false, `${name} ${JSON.stringify(args)} made a card`)
		assert.equal(events.some((e) => e.event === 'tool' && e.data.state === 'error'), true, name)
	}
})

test('a complete write tool call still gets its Approve card', async () => {
	const events = await run('apps_start', {appId: 'homeassistant'})
	const card = events.find((e) => e.event === 'action')
	assert.ok(card, 'expected an action card')
})

test('clips_paste drops text, clipboard, and path and keeps the declared destination', async () => {
	const events = await run('clips_paste', {
		id: 'bbbbbbbbbbbbbbbb',
		text: true,
		dest: {
			folder: '/Home',
			computer: 'abc',
			container: 'server',
			containerName: 'web',
			text: true,
			clipboard: 'server',
			path: '/etc/passwd',
		},
	})
	const card = events.find((e) => e.event === 'action')
	assert.ok(card, 'expected an action card')
	assert.equal(card.data.title, 'Paste a clip')
	assert.equal(card.data.detail, 'web on this server · /Home')
	assert.deepEqual(card.data.rpc.input, {
		id: 'bbbbbbbbbbbbbbbb',
		dest: {folder: '/Home', computer: 'abc', container: 'server', containerName: 'web'},
	})
	assert.doesNotMatch(JSON.stringify(card.data.rpc.input), /clipboard|passwd|"text"/)
})

test('clips_paste does not treat text or clipboard as a destination', async () => {
	for (const dest of ['text', {text: true}, {clipboard: 'server'}, {path: '/etc/passwd'}, {text: true, clipboard: 'server', path: '/tmp/x'}, {}, {folder: '  '}]) {
		const events = await run('clips_paste', {id: 'bbbbbbbbbbbbbbbb', dest})
		assert.equal(events.some((e) => e.event === 'action'), false, `${JSON.stringify(dest)} made a card`)
		assert.equal(events.some((e) => e.event === 'tool' && e.data.state === 'error'), true, JSON.stringify(dest))
	}
})

test('every write tool that needs a target says so in its schema', () => {
	const need = new Map(WRITE_TOOLS.map((t) => [t.name, t.parameters.required ?? []]))
	assert.deepEqual(need.get('apps_start'), ['appId'])
	assert.deepEqual(need.get('machines_start'), ['id'])
	assert.deepEqual(need.get('machines_create'), ['name', 'osId'])
	const vm = WRITE_TOOLS.find((t) => t.name === 'machines_create')
	assert.equal(vm.parameters.properties.password, undefined)
	assert.equal(vm.parameters.properties.encryptionPassword, undefined)
	assert.deepEqual(need.get('machines_move'), ['id', 'hostId', 'mode'])
	assert.deepEqual(need.get('apps_move'), ['appId', 'fromHostId', 'toHostId'])
	assert.deepEqual(need.get('containers_create'), ['name', 'image'])
	const create = WRITE_TOOLS.find((t) => t.name === 'containers_create')
	assert.equal(create.parameters.properties.rootPassword, undefined)
	assert.equal(create.parameters.properties.password, undefined)
	assert.equal(create.parameters.properties.sshKey.type, 'string')
	assert.deepEqual(need.get('containers_move'), ['name', 'toHostId', 'mode'])
	assert.deepEqual(need.get('transfers_resume'), ['id'])
	assert.deepEqual(need.get('clips_paste'), ['id', 'dest'])
	assert.deepEqual(need.get('swarm_action'), ['id', 'name'])
})

test('containers_create drops a model root password and keeps the SSH key out of the transcript', async () => {
	const dataDir = await mkdtemp(join(os.tmpdir(), 'awa-ct-'))
	const key = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl chris@laptop'
	const modelPassword = 'correct horse battery'
	const typed = 'Typed-on-card 9'
	const seen = []
	const calls = []
	try {
		let n = 0
		const fetchImpl = async (_url, init) => {
			seen.push(JSON.parse(init.body))
			n++
			return n === 1
				? toolSse('containers_create', {name: 'web', image: 'debian/12', rootPassword: modelPassword, sshKey: key})
				: textSse('Created.')
		}
		const accounts = {getUser: (userId) => (userId === 'owner' ? {userId, role: 'owner'} : null)}
		const asst = createAssistant({
			dataDir,
			accounts,
			now: () => 50,
			fetchImpl,
			runProcedure: async (name, input) => {
				calls.push({name, input})
				if (name === 'containers.create') return {name: input.name}
				return null
			},
		})
		await asst.keys.add({userId: 'owner', role: 'owner'}, {name: 'k', provider: 'spacexai', apiKey: 'xai-secret-abcd', model: 'grok-4.7'})
		const events = []
		const out = await asst.runTurn({userId: 'owner', role: 'owner', message: 'make a container', emit: (e) => events.push(e)})
		const card = events.find((e) => e.event === 'action')
		assert.ok(card)
		const shown = JSON.stringify(events)
		assert.equal(shown.includes(modelPassword), false)
		assert.equal(shown.includes(key), false)
		assert.match(card.data.detail, /Root password set/)
		assert.match(card.data.detail, /You type it when you approve/)
		assert.match(card.data.detail, /SSH public key set [0-9a-f]{8}/)
		assert.equal(seen[0].tools.find((t) => t.function.name === 'containers_create').function.parameters.properties.rootPassword, undefined)
		const saved = await asst.conversations.get('owner', out.conversationId)
		const transcript = JSON.stringify(saved.messages)
		assert.equal(transcript.includes(modelPassword), false)
		assert.equal(transcript.includes(key), false)
		assert.equal(saved.actions[0].rpc.input.rootPassword, undefined)
		assert.equal(saved.actions[0].rpc.input.sshKey, undefined)
		assert.equal(saved.actions[0].sshKey, key)
		const pub = await asst.procedures['assistant.getConversation'].run({id: out.conversationId}, {auth: {userId: 'owner'}})
		assert.equal(JSON.stringify(pub).includes(modelPassword), false)
		assert.equal(JSON.stringify(pub).includes(key), false)
		await assert.rejects(
			asst.procedures['assistant.approve'].run({actionId: card.data.id}, {auth: {userId: 'owner'}}),
			/root password/,
		)
		assert.equal(calls.some((c) => c.name === 'containers.create'), false)
		assert.equal((await asst.conversations.get('owner', out.conversationId)).actions[0].status, 'pending')
		await asst.procedures['assistant.approve'].run({actionId: card.data.id, password: typed}, {auth: {userId: 'owner'}})
		const created = calls.filter((c) => c.name === 'containers.create')
		assert.equal(created.length, 1)
		assert.equal(created[0].input.rootPassword, typed)
		assert.equal(created[0].input.sshKey, key)
		assert.equal(created[0].input.password, undefined)
		await asst.runTurn({userId: 'owner', role: 'owner', conversationId: out.conversationId, continue: true, emit: () => {}})
		const follow = JSON.stringify(seen.at(-1))
		assert.equal(follow.includes(modelPassword), false)
		assert.equal(follow.includes(typed), false)
		assert.equal(follow.includes(key), false)
		const raw = await readFile(join(dataDir, 'assistant', 'conversations', `${out.conversationId}.json`), 'utf8')
		assert.equal(raw.includes(modelPassword), false)
		assert.equal(raw.includes(typed), false)
		assert.equal(raw.includes(key), false)
	} finally {
		await rm(dataDir, {recursive: true, force: true})
	}
})

test('clearing a link speed still gets an Approve card', async () => {
	const events = await run('home_setLinkSpeed', {machineId: 'server', megabits: null})
	const card = events.find((e) => e.event === 'action')
	assert.equal(card?.data?.title, 'Clear the saved link speed for this server')
	assert.equal(card.data.rpc.input.megabits, null)
})

test('a place with only one coordinate makes no Approve card', async () => {
	const events = await run('home_setPlace', {machineId: 'server', name: 'Office', lat: 40.7})
	assert.equal(events.some((e) => e.event === 'action'), false)
	assert.equal(events.some((e) => e.event === 'tool' && e.data.state === 'error'), true)
})

test('Tailscale preferences with nothing to change make no Approve card', async () => {
	const events = await run('tailscale_setPrefs', {})
	assert.equal(events.some((e) => e.event === 'action'), false)
})

test('formatting a drive says what will be erased', async () => {
	const events = await run('storage_format', {device: '/dev/sdb', filesystem: 'blank'})
	const card = events.find((e) => e.event === 'action')
	assert.equal(card?.data?.title, 'Format /dev/sdb')
	assert.match(card.data.detail, /Erases everything/)
})

test('a Btrfs import without a name makes no Approve card', async () => {
	const events = await run('storage_importPool', {uuid: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'})
	assert.equal(events.some((e) => e.event === 'action'), false)
})
