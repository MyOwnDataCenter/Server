import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {mkdir, mkdtemp, rm, symlink} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {fileURLToPath} from 'node:url'

const fakePath = fileURLToPath(new URL('./fake-omarchyd.mjs', import.meta.url))

function started(script) {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [script, '0'], {stdio: ['ignore', 'pipe', 'pipe']})
		let out = ''
		let err = ''
		let settled = false
		const timer = setTimeout(() => done(new Error(`no startup line\n${out}\n${err}`)), 15_000)
		const done = (error, text) => {
			if (settled) return
			settled = true
			clearTimeout(timer)
			child.kill('SIGTERM')
			const kill = setTimeout(() => child.kill('SIGKILL'), 1000)
			kill.unref()
			if (child.exitCode != null || child.signalCode != null) {
				error ? reject(error) : resolve(text)
				return
			}
			child.on('exit', () => (error ? reject(error) : resolve(text)))
		}
		child.stdout.on('data', (b) => {
			out += b
			if (out.includes('fake omarchyd (TEST ONLY)')) done(null, out)
		})
		child.stderr.on('data', (b) => {
			err += b
		})
		child.on('error', (error) => done(error))
		child.on('exit', (code) => {
			if (!out.includes('fake omarchyd (TEST ONLY)')) done(new Error(`exited ${code}\n${out}\n${err}`))
		})
	})
}

test('fake omarchyd starts through a symlink and a path with a space', async () => {
	const dir = await mkdtemp(join(os.tmpdir(), 'omarchy-fake-'))
	try {
		const link = join(dir, 'fake-link.mjs')
		await symlink(fakePath, link)
		const spaced = join(dir, 'sp ace')
		await mkdir(spaced)
		const spacedFake = join(spaced, 'fake-omarchyd.mjs')
		await symlink(fakePath, spacedFake)
		for (const script of [link, spacedFake]) {
			const out = await started(script)
			assert.match(out, /fake omarchyd \(TEST ONLY\) at /)
		}
	} finally {
		await rm(dir, {recursive: true, force: true})
	}
})
