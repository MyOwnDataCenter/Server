import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {gitArgv} from './git-nosign.mjs'
import {createApps} from '../omarchyd/apps.mjs'

const git = (args, cwd) => execFileSync('git', gitArgv(args), {cwd, stdio: 'pipe'}).toString()

test('closing while an install is still opening its page does not leave the page listening', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'gateway-close-'))
	const prev = process.env.DOCKER_HOST
	const port = 28111
	let release = () => {}
	const started = new Promise((resolve) => {
		release = resolve
	})
	const run = async (cmd, args, opts = {}) => {
		if (cmd === 'git') return git(args, opts.cwd)
		if (cmd === 'systemctl' || cmd === 'setfacl' || cmd === 'bwrap') return ''
		if (cmd === 'podman') return args[0] === 'info' ? '{}' : ''
		if (cmd === 'docker-compose') {
			if (args[0] === 'version') return 'Docker Compose version v2.30.0'
			if (args.includes('up')) await started
			return ''
		}
		throw new Error(`${cmd} not simulated`)
	}
	try {
		await writeFile(join(root, 'podman.sock'), '')
		process.env.DOCKER_HOST = `unix://${join(root, 'podman.sock')}`
		const store = join(root, 'store')
		await mkdir(join(store, 'page'), {recursive: true})
		await writeFile(join(store, 'page/umbrel-app.yml'), `manifestVersion: 1\nid: page\nname: Page\nport: ${port}\n`)
		await writeFile(join(store, 'page/docker-compose.yml'), 'services:\n  app_proxy:\n    environment:\n      APP_HOST: page_web_1\n      APP_PORT: 8080\n  web:\n    image: x\n')
		git(['init', '-q', '-b', 'main'], store)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '.'], store)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'store'], store)
		const apps = createApps({dataDir: join(root, 'data'), home: join(root, 'home'), allowFileStores: true, gatewayHost: '127.0.0.1', defaultStores: [{url: `file://${store}`}], run, systemApps: null, healEveryMs: 0})
		assert.equal(await apps.procedures['apps.install'].run({appId: 'page'}), true)
		apps.close()
		release()
		await new Promise((r) => setTimeout(r, 200))
		const open = await new Promise((resolve) => {
			const socket = net.connect(port, '127.0.0.1')
			socket.once('connect', () => {
				socket.destroy()
				resolve(true)
			})
			socket.once('error', () => resolve(false))
		})
		assert.equal(open, false)
	} finally {
		if (prev === undefined) delete process.env.DOCKER_HOST
		else process.env.DOCKER_HOST = prev
		await rm(root, {recursive: true, force: true})
	}
})
