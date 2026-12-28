import assert from 'node:assert/strict'
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {after, test} from 'node:test'

import {createHelper} from '../helper/helper.mjs'
import {openAccounts} from '../omarchyd/accounts.mjs'
import {startOmarchyd} from '../omarchyd/server.mjs'

const user = {name: 'chris', uid: 1000, gid: 1000, home: '/home/chris'}
const tempDirs = []
after(async () => {
	for (const dir of tempDirs) await rm(dir, {recursive: true, force: true})
})

function fakePower(start = 'performance') {
	let profile = start
	const calls = []
	return {
		calls,
		run: async (cmd, args) => {
			calls.push([cmd, args])
			if (cmd !== 'powerprofilesctl') throw new Error(`unexpected ${cmd}`)
			if (args[0] === 'get' && args.length === 1) return `${profile}\n`
			if (args[0] === 'list' && args.length === 1)
				return ['power-saver', 'balanced', 'performance'].flatMap((name) => [`${name === profile ? '*' : ' '} ${name}:`, '    CpuDriver: intel_pstate']).concat('').join('\n')
			if (args[0] === 'set' && args.length === 2) {
				profile = args[1]
				return ''
			}
			throw new Error(`unexpected ${args.join(' ')}`)
		},
	}
}

test('the root helper reads and sets the host power profile', async () => {
	const power = fakePower()
	const helper = createHelper({user, run: power.run, fs: {access: async () => {}}})
	assert.deepEqual(JSON.parse(await helper.handle('power-profile')), {profile: 'performance', profiles: ['power-saver', 'balanced', 'performance']})
	assert.deepEqual(JSON.parse(await helper.handle('power-profile', ['balanced'])), {profile: 'balanced', profiles: ['power-saver', 'balanced', 'performance']})
	assert.deepEqual(power.calls.filter((c) => c[1][0] === 'set'), [['powerprofilesctl', ['set', 'balanced']]])
	await assert.rejects(() => helper.handle('power-profile', ['turbo']), /balanced|power-saver|performance/)
})

test('only the owner can change this server’s power profile', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'power-profile-'))
	tempDirs.push(root)
	const home = join(root, 'home')
	const data = join(root, 'data')
	await mkdir(join(home, 'Documents'), {recursive: true})
	const accounts = await openAccounts(data)
	await accounts.createOwner({name: 'Chris', password: 'correct horse'})
	const state = JSON.parse(await readFile(join(data, 'accounts.json'), 'utf8'))
	state.users.push({...state.users[0], userId: 'member', name: 'Pat', role: 'member'})
	await writeFile(join(data, 'accounts.json'), JSON.stringify(state, null, '\t'))
	let profile = 'performance'
	const helperCalls = []
	const d = await startOmarchyd({
		port: 0,
		dataDir: data,
		home,
		updaterOptions: {autoCheck: false},
		storageOptions: {
			run: async (cmd, args) => {
				if (cmd === 'sudo' && args[2] === 'power-profile') {
					helperCalls.push(args.slice(2))
					if (args[3]) profile = args[3]
					return JSON.stringify({profile, profiles: ['power-saver', 'balanced', 'performance']})
				}
				return ''
			},
		},
	})
	const call = async (kind, path, input, headers) => {
		const url = new URL(`${d.url}/trpc/${path}`)
		const init = {method: kind === 'mutation' ? 'POST' : 'GET', headers: {...headers}}
		if (kind === 'mutation') {
			init.headers['content-type'] = 'application/json'
			init.body = JSON.stringify(input ?? null)
		} else if (input !== undefined) url.searchParams.set('input', JSON.stringify(input))
		const r = await fetch(url, init)
		return {status: r.status, body: await r.json()}
	}
	const login = async (userId) => {
		const r = await call('mutation', 'user.loginNative', {userId, password: 'correct horse', client: {id: 't'}})
		assert.equal(r.status, 200)
		return {authorization: `Bearer ${r.body.result.data.accessToken}`}
	}
	try {
		const member = await login('member')
		const owner = await login('owner')
		const seen = await call('query', 'system.powerProfile', undefined, owner)
		assert.equal(seen.status, 200)
		assert.equal(seen.body.result.data.profile, 'performance')
		const refused = await call('mutation', 'system.setPowerProfile', {profile: 'balanced'}, member)
		assert.equal(refused.status, 403)
		assert.match(refused.body.error.message, /owner/i)
		const saved = await call('mutation', 'system.setPowerProfile', {profile: 'balanced'}, owner)
		assert.equal(saved.status, 200)
		assert.equal(saved.body.result.data.profile, 'balanced')
		assert.deepEqual(helperCalls, [['power-profile'], ['power-profile', 'balanced']])
		const bad = await call('mutation', 'system.setPowerProfile', {profile: 'turbo'}, owner)
		assert.equal(bad.status, 400)
	} finally {
		await d.close()
	}
})
