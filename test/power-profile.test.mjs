import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {chmod, chown, lstat, mkdir, mkdtemp, open, readFile, realpath, rename, rm, symlink, unlink, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {after, test} from 'node:test'
import {promisify} from 'node:util'
import {fileURLToPath} from 'node:url'

import {createHelper} from '../helper/helper.mjs'
import {openAccounts} from '../omarchyd/accounts.mjs'
import {startOmarchyd} from '../omarchyd/server.mjs'

const tempDirs = []
after(async () => {
	for (const dir of tempDirs) await rm(dir, {recursive: true, force: true})
})

async function ownerHome() {
	const home = await mkdtemp(join(os.tmpdir(), 'power-home-'))
	tempDirs.push(home)
	return {name: 'chris', uid: process.getuid?.() ?? 1000, gid: process.getgid?.() ?? 1000, home}
}

function fakePower(start = 'performance', {battery = false} = {}) {
	let profile = start
	const calls = []
	return {
		calls,
		run: async (cmd, args) => {
			calls.push([cmd, args])
			if (cmd === 'busctl') return battery ? 'b true\n' : 'b false\n'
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

const disk = {access: async () => {}, mkdir, writeFile, realpath, chown, chmod, lstat, unlink, open, rename}

test('the root helper reads and sets the host power profile', async () => {
	const user = await ownerHome()
	const power = fakePower()
	const helper = createHelper({user, run: power.run, fs: disk})
	assert.deepEqual(JSON.parse(await helper.handle('power-profile')), {profile: 'performance', profiles: ['power-saver', 'balanced', 'performance']})
	assert.deepEqual(JSON.parse(await helper.handle('power-profile', ['balanced'])), {profile: 'balanced', profiles: ['power-saver', 'balanced', 'performance']})
	assert.deepEqual(power.calls.filter((c) => c[0] === 'powerprofilesctl' && c[1][0] === 'set'), [['powerprofilesctl', ['set', 'balanced']]])
	assert.equal(await readFile(join(user.home, '.local', 'state', 'omarchy', 'powerprofiles', 'ac'), 'utf8'), 'balanced\n')
	await assert.rejects(() => helper.handle('power-profile', ['turbo']), /balanced|power-saver|performance/)
})

test('the root helper saves the battery power profile while this computer is on battery', async () => {
	const user = await ownerHome()
	const power = fakePower('performance', {battery: true})
	const helper = createHelper({user, run: power.run, fs: disk})
	await helper.handle('power-profile', ['power-saver'])
	assert.equal(await readFile(join(user.home, '.local', 'state', 'omarchy', 'powerprofiles', 'battery'), 'utf8'), 'power-saver\n')
})

test('saving the power profile replaces a symlink instead of writing through it', async () => {
	const user = await ownerHome()
	const power = fakePower()
	const helper = createHelper({user, run: power.run, fs: disk})
	const outside = join(user.home, 'outside-profile')
	await writeFile(outside, 'keep\n')
	const state = join(user.home, '.local', 'state', 'omarchy', 'powerprofiles')
	await mkdir(state, {recursive: true})
	await symlink(outside, join(state, 'ac'))
	await helper.handle('power-profile', ['balanced'])
	assert.equal(await readFile(outside, 'utf8'), 'keep\n')
	assert.equal((await lstat(join(state, 'ac'))).isSymbolicLink(), false)
	assert.equal(await readFile(join(state, 'ac'), 'utf8'), 'balanced\n')
})

test('saving the power profile gives newly created state folders to the owner', async () => {
	const user = await ownerHome()
	const home = await realpath(user.home)
	const power = fakePower()
	const owned = []
	const helper = createHelper({
		user,
		run: power.run,
		fs: {
			...disk,
			open: async (path, flags, mode) => {
				const fh = await open(path, flags, mode)
				if (typeof fh.chown === 'function') {
					const orig = fh.chown.bind(fh)
					fh.chown = async (uid, gid) => {
						owned.push(await realpath(path).catch(() => path))
						return orig(uid, gid)
					}
				}
				return fh
			},
		},
	})
	await helper.handle('power-profile', ['balanced'])
	for (const rel of ['.local', '.local/state', '.local/state/omarchy', '.local/state/omarchy/powerprofiles']) {
		assert.equal(owned.includes(join(home, rel)), true)
	}
})

test('a failed power profile change restores the saved choice', async () => {
	const user = await ownerHome()
	const power = fakePower()
	const helper = createHelper({
		user,
		run: async (cmd, args) => {
			if (cmd === 'powerprofilesctl' && args[0] === 'set') throw new Error('set failed')
			return power.run(cmd, args)
		},
		fs: disk,
	})
	const state = join(user.home, '.local', 'state', 'omarchy', 'powerprofiles')
	await mkdir(state, {recursive: true})
	await writeFile(join(state, 'ac'), 'power-saver\n')
	await assert.rejects(() => helper.handle('power-profile', ['balanced']), /set failed/)
	assert.equal(await readFile(join(state, 'ac'), 'utf8'), 'power-saver\n')
	assert.equal(JSON.parse(await helper.handle('power-profile')).profile, 'performance')
})

test('a failed power profile change leaves no saved file when none was saved', async () => {
	const user = await ownerHome()
	const power = fakePower()
	const helper = createHelper({
		user,
		run: async (cmd, args) => {
			if (cmd === 'powerprofilesctl' && args[0] === 'set') throw new Error('set failed')
			return power.run(cmd, args)
		},
		fs: disk,
	})
	await assert.rejects(() => helper.handle('power-profile', ['balanced']), /set failed/)
	await assert.rejects(() => readFile(join(user.home, '.local', 'state', 'omarchy', 'powerprofiles', 'ac'), 'utf8'), /ENOENT/)
	assert.equal(JSON.parse(await helper.handle('power-profile')).profile, 'performance')
})

test('a failed power profile change does not overwrite a later save', async () => {
	const user = await ownerHome()
	let profile = 'performance'
	let release
	const gate = new Promise((resolve) => {
		release = resolve
	})
	let started
	const firstStarted = new Promise((resolve) => {
		started = resolve
	})
	let sets = 0
	const run = async (cmd, args) => {
		if (cmd === 'busctl') return 'b false\n'
		if (cmd !== 'powerprofilesctl') throw new Error(`unexpected ${cmd}`)
		if (args[0] === 'get' && args.length === 1) return `${profile}\n`
		if (args[0] === 'list' && args.length === 1)
			return ['power-saver', 'balanced', 'performance'].flatMap((name) => [`${name === profile ? '*' : ' '} ${name}:`, '    CpuDriver: intel_pstate']).concat('').join('\n')
		if (args[0] === 'set' && args.length === 2) {
			sets += 1
			if (sets === 1) {
				started()
				await gate
				throw new Error('set failed')
			}
			profile = args[1]
			return ''
		}
		throw new Error(`unexpected ${args.join(' ')}`)
	}
	const helper = createHelper({user, run, fs: disk})
	const first = helper.handle('power-profile', ['balanced'])
	await firstStarted
	const second = helper.handle('power-profile', ['power-saver'])
	await new Promise((resolve) => setTimeout(resolve, 80))
	release()
	await assert.rejects(() => first, /set failed/)
	assert.equal(JSON.parse(await second).profile, 'power-saver')
	assert.equal(await readFile(join(user.home, '.local', 'state', 'omarchy', 'powerprofiles', 'ac'), 'utf8'), 'power-saver\n')
})

test('saving the power profile works when node:ffi is unavailable', async () => {
	const run = promisify(execFile)
	await run(process.execPath, ['--no-experimental-ffi', '-e', ''])
	const user = await ownerHome()
	const helper = fileURLToPath(new URL('../helper/helper.mjs', import.meta.url))
	const script = `
		import {createHelper} from ${JSON.stringify(helper)}
		import {readFile} from 'node:fs/promises'
		import {join} from 'node:path'
		const user = ${JSON.stringify({name: 'chris', uid: process.getuid?.() ?? 1000, gid: process.getgid?.() ?? 1000, home: user.home})}
		let profile = 'performance'
		const helper = createHelper({
			user,
			fs: {
				access: async () => {},
				mkdir: (await import('node:fs/promises')).mkdir,
				writeFile: (await import('node:fs/promises')).writeFile,
				realpath: (await import('node:fs/promises')).realpath,
				chown: (await import('node:fs/promises')).chown,
				chmod: (await import('node:fs/promises')).chmod,
				lstat: (await import('node:fs/promises')).lstat,
				unlink: (await import('node:fs/promises')).unlink,
				open: (await import('node:fs/promises')).open,
				rename: (await import('node:fs/promises')).rename,
			},
			run: async (cmd, args) => {
				if (cmd === 'busctl') return 'b false\\n'
				if (cmd !== 'powerprofilesctl') throw new Error('unexpected ' + cmd)
				if (args[0] === 'get') return profile + '\\n'
				if (args[0] === 'list') return '  power-saver:\\n  balanced:\\n* performance:\\n'
				if (args[0] === 'set') { profile = args[1]; return '' }
				throw new Error('unexpected ' + args.join(' '))
			},
		})
		await helper.handle('power-profile', ['balanced'])
		process.stdout.write(await readFile(join(user.home, '.local', 'state', 'omarchy', 'powerprofiles', 'ac'), 'utf8'))
	`
	const {stdout} = await run(process.execPath, ['--no-experimental-ffi', '--input-type=module', '-e', script])
	assert.equal(stdout, 'balanced\n')
})

test('an empty Omarchy power profile lock does not block a later change', async () => {
	const user = await ownerHome()
	const power = fakePower()
	const helper = createHelper({user, run: power.run, fs: disk})
	const state = join(user.home, '.local', 'state', 'omarchy', 'powerprofiles')
	await mkdir(state, {recursive: true})
	await writeFile(join(state, '.lock'), '')
	await helper.handle('power-profile', ['balanced'])
	assert.equal(await readFile(join(state, 'ac'), 'utf8'), 'balanced\n')
	assert.equal(await readFile(join(state, '.lock'), 'utf8'), '')
})

test('a failed saved-profile write restores the previous choice', async () => {
	const user = await ownerHome()
	const power = fakePower()
	const helper = createHelper({
		user,
		run: power.run,
		fs: {
			...disk,
			open: async (path, flags, mode) => {
				const fh = await open(path, flags, mode)
				if (String(path).endsWith('.new')) {
					fh.writeFile = async () => {
						throw new Error('write failed')
					}
				}
				return fh
			},
		},
	})
	const state = join(user.home, '.local', 'state', 'omarchy', 'powerprofiles')
	await mkdir(state, {recursive: true})
	await writeFile(join(state, 'ac'), 'power-saver\n')
	await assert.rejects(() => helper.handle('power-profile', ['balanced']), /write failed|saved power profile/)
	assert.equal(await readFile(join(state, 'ac'), 'utf8'), 'power-saver\n')
	assert.deepEqual(power.calls.filter((c) => c[0] === 'powerprofilesctl' && c[1][0] === 'set'), [])
	assert.equal(JSON.parse(await helper.handle('power-profile')).profile, 'performance')
})

test('saving the power profile refuses a state folder that is a symlink', async () => {
	const user = await ownerHome()
	const power = fakePower()
	const helper = createHelper({user, run: power.run, fs: disk})
	const outside = join(user.home, 'outside-state')
	await mkdir(outside, {recursive: true})
	await writeFile(join(outside, 'ac'), 'keep\n')
	await symlink(outside, join(user.home, '.local'))
	await assert.rejects(() => helper.handle('power-profile', ['balanced']), /saved power profile/)
	assert.equal(await readFile(join(outside, 'ac'), 'utf8'), 'keep\n')
	assert.deepEqual(power.calls.filter((c) => c[0] === 'powerprofilesctl' && c[1][0] === 'set'), [])
	assert.equal(JSON.parse(await helper.handle('power-profile')).profile, 'performance')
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
