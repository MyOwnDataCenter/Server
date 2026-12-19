// Your own images for network boot (omarchyd/netboot-images.mjs, netboot-guest.mjs): publishing a
// machine, versions, the start scripts, and sharing. The sharing test runs only where QEMU's
// qemu-storage-daemon and qemu-img are installed.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {execFile, execFileSync} from 'node:child_process'
import {promisify} from 'node:util'
import {chmod, copyFile, mkdtemp, readFile, rm, stat, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import net from 'node:net'

import {byteReader, createNetbootImages, createNbdGuard, createShareGrants, ENROLL_FRESH_MS, hostName, imageScript, joinScript, menuLabel, messageScript, moveJoinTicket, nbdExportName, parseSums, reserveJoinTicket, safeArgs, TICKET_MS} from '../omarchyd/netboot-images.mjs'
import {bootScript} from '../omarchyd/netboot.mjs'
import {createHash} from 'node:crypto'
import {mkdir} from 'node:fs/promises'

const exec = promisify(execFile)
const has = (cmd) => {
	try {
		execFileSync(cmd, ['--version'], {stdio: 'ignore'})
		return true
	} catch {
		return false
	}
}
const sha = (b) => createHash('sha256').update(b).digest('hex')

async function withDir(fn) {
	const dir = await mkdtemp(join(tmpdir(), 'modc-nbimg-'))
	try {
		return await fn(dir)
	} finally {
		await rm(dir, {recursive: true, force: true})
	}
}

/** A machine on this server: running with a guest agent, or stopped without one. */
function fakeMachine(dir, {running = true, agent = true} = {}) {
	const calls = []
	let state = running ? 'running' : 'stopped'
	const src = {
		name: 'Lab desktop VM',
		firmware: 'efi',
		disk: {file: join(dir, 'vm-disk.qcow2')},
		agent: agent
			? {
					exec: async ({path, args}) => (calls.push(['exec', path, ...args]), {pid: 7}),
					status: async () => ({exited: true, exitcode: 0, out: 'BOOT_IMAGE=/vmlinuz-6.8 root=UUID=abc ro quiet splash nvidia-drm.modeset=1 "$(x)"\n'}),
					osInfo: async () => ({'pretty-name': 'Omarchy 3.2 (Arch Linux)'}),
				}
			: null,
		state: async () => state,
		shutdown: async () => (calls.push('shutdown'), (state = 'stopped')),
		start: async () => (calls.push('start'), (state = 'running')),
	}
	return {src, calls, setState: (s) => (state = s)}
}

// qemu-img stand-in: convert copies, create writes a small file.
const fakeRun = (log = []) => async (cmd, args) => {
	log.push([cmd, ...args])
	if (cmd === 'qemu-img' && args[0] === 'convert') await copyFile(args.at(-2), args.at(-1))
	if (cmd === 'qemu-img' && args[0] === 'create') await writeFile(args[args.indexOf('-F') + 2], 'overlay')
	return ''
}

async function waitJob(images) {
	for (let i = 0; i < 200; i++) {
		const s = await images.status()
		if (s.job?.done) return s
		await new Promise((r) => setTimeout(r, 10))
	}
	throw new Error('the job didn’t finish')
}

test('names: hostnames from labels, menu labels without anything iPXE would expand', () => {
	assert.equal(hostName('Desk One', 'aa:bb:cc:00:11:22'), 'desk-one')
	assert.equal(hostName('Kid’s PC!!', 'aa:bb:cc:00:11:22'), 'kid-s-pc')
	assert.equal(hostName('', 'aa:bb:cc:00:11:22'), 'modc-001122')
	assert.equal(hostName('Ünïcode', 'x'), 'unicode')
	assert.equal(menuLabel('Lab ${evil} \\ desktop'), 'Lab evil desktop')
	assert.equal(menuLabel(''), 'Image')
})

test('kernel arguments: plain words only, never where the system is', () => {
	assert.deepEqual(safeArgs('BOOT_IMAGE=/vmlinuz root=UUID=abc ro quiet nvidia-drm.modeset=1 "$(x)" modc.mode=run ip=dhcp'), ['ro', 'quiet', 'nvidia-drm.modeset=1'])
	assert.deepEqual(parseSums(`${'a'.repeat(64)}  vmlinuz\n${'b'.repeat(64)} *loader.img\nnope\n`), {vmlinuz: 'a'.repeat(64), 'loader.img': 'b'.repeat(64)})
})

test('the start script boots the loader with where the image is, and the image’s own arguments', () => {
	const common = {serverIp: '192.168.25.80', httpPort: 8069, nbdPort: 10809, name: 'desk-one', id: 'f00d', label: 'Lab ${x} desktop', args: ['quiet', 'nvidia-drm.modeset=1']}
	const run = imageScript({...common, mode: 'run', exportName: 'run-aa'})
	const kernel = run.split('\n').find((l) => l.startsWith('kernel '))
	assert.equal(
		kernel,
		`kernel http://192.168.25.80:8069/loader/vmlinuz initrd=loader.img console=tty0 quiet modc.mode=run modc.nbd=192.168.25.80:10809:run-aa modc.name=desk-one modc.id=f00d modc.label=Lab_x_desktop modc.fw=efi modc.http=192.168.25.80:8069 modc.args=${Buffer.from('quiet nvidia-drm.modeset=1').toString('hex')} BOOTIF=01-\${netX/mac:hexhyp} || goto failed`,
	)
	assert.match(run, /^initrd http:\/\/192\.168\.25\.80:8069\/loader\/loader\.img \|\| goto failed$/m)
	assert.match(imageScript({...common, mode: 'install', exportName: 'img-bb', firmware: 'bios', args: []}), /modc\.mode=install modc\.nbd=192\.168\.25\.80:10809:img-bb .*modc\.fw=bios modc\.http=192\.168\.25\.80:8069 BOOTIF/)
	assert.doesNotMatch(run, /modc\.join=/)
	assert.match(imageScript({...common, mode: 'run', exportName: 'run-aa', join: 'ab'.repeat(16)}), /modc\.http=192\.168\.25\.80:8069 modc\.join=abababababababababababababababab /)
	// Not sent and not started are told apart: a refused start on UEFI is Secure Boot, not network boot being off.
	assert.match(run, /^boot \|\| goto refused$/m)
	assert.match(run, /:failed\necho This server did not send the loader\. Check that network boot is on\.\ngoto back\n/)
	assert.match(run, /:refused\necho This computer would not start the loader\. Secure Boot is probably on\.\n[\s\S]*?Turn Secure Boot off[^\n]*\n:back\n/)
	const bios = imageScript({...common, mode: 'install', exportName: 'img-bb', firmware: 'bios', args: []})
	assert.match(bios, /:refused\necho This computer would not start the loader\.\n:back\n/)
	assert.doesNotMatch(bios, /Secure Boot/)
	for (const line of run.split('\n').filter((l) => l.startsWith('echo '))) assert.doesNotMatch(line, /['"$\\]/, 'nothing iPXE would read as quoting or a setting')
	// On the menu: run on any 64-bit PC, install only where the firmware matches.
	const menu = bootScript({images: [{id: '0123456789', name: 'Lab desktop', firmware: 'bios'}]})
	assert.match(menu, /^iseq \$\{arch\} x86_64 && item modc_run_0123456789 \$\{space\} Lab desktop: run from this server \|\|$/m)
	assert.match(menu, /^iseq \$\{arch\} x86_64 && iseq \$\{platform\} pcbios && item modc_install_0123456789 /m)
	assert.match(menu, /^chain modc\/run\/0123456789\/\$\{netX\/mac:hexraw\}\.ipxe \|\| goto modc_failed$/m)
	assert.doesNotMatch(bootScript({images: [{id: '../etc', name: 'x'}]}), /etc/, 'ids are checked')
	assert.match(bootScript({pick: 'install:0123456789', images: [{id: '0123456789', name: 'L', firmware: 'efi'}]}), /^set modc_pick modc_install_0123456789\ngoto modc_go$/m)
})

test('publishing copies the machine’s disk as it is, shutting it down and starting it again if it runs', async () => {
	await withDir(async (dataDir) => {
		await writeFile(join(dataDir, 'vm-disk.qcow2'), 'the disk')
		const m = fakeMachine(dataDir)
		const ran = []
		const images = createNetbootImages({dataDir, machineSource: async () => m.src, run: fakeRun(ran), log: () => {}, waitMs: {shutdown: 1000, poll: 1}})
		await assert.rejects(images.publish({machineId: 'vm1', name: ''}), /name/)
		await images.publish({machineId: 'vm1', name: 'Lab desktop'})
		const s = await waitJob(images)
		assert.equal(s.job.error, null)
		const img = s.images[0]
		assert.match(img.id, /^[0-9a-f]{10}$/)
		assert.deepEqual([img.name, img.os, img.firmware, img.version], ['Lab desktop', 'Omarchy 3.2 (Arch Linux)', 'efi', 1])
		assert.deepEqual(m.calls, [['exec', '/bin/cat', '/proc/cmdline'], 'shutdown', 'start'], 'only reads its arguments: nothing inside is changed')
		const dir = join(dataDir, 'netboot', 'images', img.id, 'v1')
		assert.equal(await readFile(join(dir, 'disk.qcow2'), 'utf8'), 'the disk')
		assert.deepEqual(ran[0], ['qemu-img', 'convert', '-O', 'qcow2', join(dataDir, 'vm-disk.qcow2'), join(`${dir}.part`, 'disk.qcow2')])
		const saved = JSON.parse(await readFile(join(dataDir, 'netboot', 'images.json'), 'utf8'))
		assert.deepEqual(saved.images[0].versions[0].args, ['ro', 'quiet', 'splash', 'nvidia-drm.modeset=1'])
		await assert.rejects(images.publish({machineId: 'vm1', name: 'lab DESKTOP'}), /already an image/)

		// A new version replaces the old one, which nothing uses. A stopped machine without an agent is fine.
		const off = fakeMachine(dataDir, {running: false, agent: false})
		const images2 = createNetbootImages({dataDir, machineSource: async () => off.src, run: fakeRun(), log: () => {}, waitMs: {shutdown: 1000, poll: 1}})
		await images2.publish({machineId: 'vm1', imageId: img.id})
		const s2 = await waitJob(images2)
		assert.equal(s2.images[0].version, 2)
		assert.deepEqual(off.calls, [], 'stopped: not started, not stopped')
		await assert.rejects(stat(join(dataDir, 'netboot', 'images', img.id, 'v1')))
		assert.ok(await stat(join(dataDir, 'netboot', 'images', img.id, 'v2', 'disk.qcow2')))

		await images2.rename({imageId: img.id, name: 'Lab'})
		assert.equal((await images2.status()).images[0].name, 'Lab')
		await images2.remove({imageId: img.id})
		assert.deepEqual((await images2.status()).images, [])
		await assert.rejects(stat(join(dataDir, 'netboot', 'images', img.id)))
	})
})

test('a machine that is busy or won’t shut down isn’t forced', async () => {
	await withDir(async (dataDir) => {
		const m = fakeMachine(dataDir)
		m.src.shutdown = async () => m.calls.push('shutdown')
		const images = createNetbootImages({dataDir, machineSource: async () => m.src, run: fakeRun(), log: () => {}, waitMs: {shutdown: 30, poll: 5}})
		await images.publish({machineId: 'vm1', name: 'Stubborn'})
		assert.match((await waitJob(images)).job.error, /didn’t shut down/)
		assert.equal(m.calls.includes('start'), false, 'still running: nothing to start')
		const busy = fakeMachine(dataDir, {agent: false})
		busy.setState('installing')
		const images2 = createNetbootImages({dataDir, machineSource: async () => busy.src, run: fakeRun(), log: () => {}, waitMs: {shutdown: 30, poll: 5}})
		await images2.publish({machineId: 'vm1', name: 'Busy'})
		assert.match((await waitJob(images2)).job.error, /is installing/)
		assert.deepEqual((await images2.status()).images, [])
	})
})

test('the loader is downloaded once and must match its checksums', async () => {
	await withDir(async (dataDir) => {
		const files = {vmlinuz: Buffer.from('kernel'), 'loader.img': Buffer.alloc(3000, 7)}
		let sums = `${sha(files.vmlinuz)}  vmlinuz\n${sha(files['loader.img'])}  loader.img\n`
		const fetched = []
		const fetchImpl = async (url) => {
			fetched.push(url.split('/').pop())
			const name = url.split('/').pop()
			const body = name === 'SHA256SUMS' ? Buffer.from(sums) : files[name]
			return {ok: Boolean(body), status: body ? 200 : 404, arrayBuffer: async () => body}
		}
		const loader = {files: ['vmlinuz', 'loader.img'], base: 'https://example.test/rel', sha256: null, maxBytes: 1e6}
		const ports = {nbd: await freePort(), http: await freePort()}
		const images = createNetbootImages({dataDir, fetchImpl, loader, ports, spawnImpl: () => ({once() {}, stderr: null, exitCode: 1, kill() {}}), log: () => {}})
		await assert.rejects(images.startServing(), /disk sharing/i, 'sharing needs QEMU; the loader came first')
		assert.deepEqual(fetched, ['SHA256SUMS', 'vmlinuz', 'loader.img'])
		assert.deepEqual(await readFile(join(dataDir, 'netboot', 'loader', 'loader.img')), files['loader.img'])
		await assert.rejects(images.startServing(), /disk sharing/i)
		assert.equal(fetched.length, 3, 'kept files aren’t downloaded again')
		// A changed file is fetched again and refused when it doesn't match.
		await writeFile(join(dataDir, 'netboot', 'loader', 'vmlinuz'), 'tampered')
		files.vmlinuz = Buffer.from('something else')
		await assert.rejects(images.startServing(), /doesn’t match its checksum/)
		// A pinned sum wins over the release's list.
		sums = `${sha(files.vmlinuz)}  vmlinuz\n${sha(files['loader.img'])}  loader.img\n`
		const pinned = createNetbootImages({dataDir, fetchImpl, loader: {...loader, sha256: {vmlinuz: 'f'.repeat(64), 'loader.img': sha(files['loader.img'])}}, ports, log: () => {}})
		await assert.rejects(pinned.startServing(), /doesn’t match its checksum/)
	})
})

test('a new loader release downloads while the one here keeps working, then replaces it; if it can’t download, the old one stays', async () => {
	await withDir(async (dataDir) => {
		const rel = {r1: {vmlinuz: Buffer.from('kernel one'), 'loader.img': Buffer.alloc(100, 1)}, r2: {vmlinuz: Buffer.from('kernel two'), 'loader.img': Buffer.alloc(100, 2)}}
		const fetched = []
		let down = false
		let gate = null
		const fetchImpl = async (url) => {
			const [r, name] = url.split('/').slice(-2)
			fetched.push(`${r}/${name}`)
			if (gate) await gate
			if (down || !rel[r]) return {ok: false, status: 503, arrayBuffer: async () => Buffer.alloc(0)}
			const files = rel[r]
			const body = name === 'SHA256SUMS' ? Buffer.from(`${sha(files.vmlinuz)}  vmlinuz\n${sha(files['loader.img'])}  loader.img\n`) : files[name]
			return {ok: true, status: 200, arrayBuffer: async () => body}
		}
		const ports = {nbd: await freePort(), http: await freePort()}
		const at = (r) => createNetbootImages({dataDir, fetchImpl, ports, loader: {release: r, files: ['vmlinuz', 'loader.img'], base: `https://example.test/${r}`, sha256: null, maxBytes: 1e6}, spawnImpl: () => ({once() {}, stderr: null, exitCode: 1, kill() {}}), log: () => {}})
		const dir = join(dataDir, 'netboot', 'loader')
		// A server from before releases were noted: loader 1's files in the loader folder, no RELEASE.
		await mkdir(dir, {recursive: true})
		for (const [f, b] of Object.entries(rel.r1)) await writeFile(join(dir, f), b)
		await writeFile(join(dir, 'SHA256SUMS'), `${sha(rel.r1.vmlinuz)}  vmlinuz\n${sha(rel.r1['loader.img'])}  loader.img\n`)
		// Starting doesn't wait for the download: it goes on (to disk sharing, which needs QEMU here).
		let release
		gate = new Promise((r) => (release = r))
		const two = at('r2')
		await assert.rejects(two.startServing(), /disk sharing/i)
		assert.deepEqual(await readFile(join(dir, 'vmlinuz')), rel.r1.vmlinuz, 'loader 1 is still here while 2 downloads')
		release()
		gate = null
		await two.loaderSettled()
		assert.deepEqual(fetched, ['r2/SHA256SUMS', 'r2/vmlinuz', 'r2/loader.img'])
		assert.deepEqual(await readFile(join(dir, 'r2', 'vmlinuz')), rel.r2.vmlinuz)
		assert.equal((await readFile(join(dir, 'RELEASE'), 'utf8')).trim(), 'r2')
		await assert.rejects(readFile(join(dir, 'vmlinuz')), /ENOENT/, 'the old loader is cleared away once 2 is ready')
		await assert.rejects(at('r2').startServing(), /disk sharing/i)
		assert.equal(fetched.length, 3, 'the release it holds isn’t downloaded again')
		// A newer release that can't download: the one it has keeps working.
		down = true
		const three = at('r3')
		await assert.rejects(three.startServing(), /disk sharing/i)
		await three.loaderSettled()
		assert.deepEqual(fetched.slice(3), ['r3/SHA256SUMS'])
		assert.equal((await readFile(join(dir, 'RELEASE'), 'utf8')).trim(), 'r2')
		assert.deepEqual(await readFile(join(dir, 'r2', 'vmlinuz')), rel.r2.vmlinuz)
		// With nothing to start computers with, it waits for the download, and says when it fails.
		await rm(join(dir, 'r2'), {recursive: true})
		await assert.rejects(at('r3').startServing(), /didn’t download \(503\)/)
	})
})

test('a computer asking before sharing is ready is told so, not “Not found”', async () => {
	await withDir(async (dataDir) => {
		const images = createNetbootImages({dataDir, ports: {nbd: 1, http: 2}, loader: {files: [], base: null}, log: () => {}})
		await mkdir(join(dataDir, 'netboot'), {recursive: true})
		await writeFile(join(dataDir, 'netboot', 'images.json'), JSON.stringify({images: [{id: '0123456789', name: 'Omarchy', machineId: null, os: 'Linux', firmware: 'efi', versions: [{v: 1, at: 1, token: 'a'.repeat(32), args: []}]}], disks: []}))
		const who = () => ({name: 'laptop'})
		const text = await images.script('modc/run/0123456789/aabbccddeeff.ipxe', {serverIp: '192.168.25.80', who})
		assert.match(text, /^#!ipxe\necho Your own images are not being shared by this server right now\.\n/)
		assert.match(text, /prompt --timeout 30000 Press any key to go back \|\|\nexit 1\n$/)
		assert.equal(await images.script('modc/run/9999999999/aabbccddeeff.ipxe', {serverIp: '192.168.25.80', who}), null, 'an image that isn’t here')
		assert.equal(await images.script('modc/run/0123456789/aabbccddeeff.ipxe', {serverIp: '192.168.25.80', who: () => null}), null, 'a computer that isn’t answered')
		for (const line of messageScript(['It’s ${x} "q"', 'plain']).split('\n').filter((l) => l.startsWith('echo '))) assert.doesNotMatch(line, /[^\x20-\x7e]|['"$\\{}]/)
	})
})

const freePort = () =>
	new Promise((resolve) => {
		const s = net.createServer().listen(0, '127.0.0.1', () => {
			const p = s.address().port
			s.close(() => resolve(p))
		})
	})

test('sharing: each computer gets its own disk on this server, the image is read-only, HTTP serves only the loader', {skip: !has('qemu-storage-daemon') || !has('qemu-img')}, async () => {
	await withDir(async (dataDir) => {
		execFileSync('qemu-img', ['create', '-q', '-f', 'qcow2', join(dataDir, 'vm-disk.qcow2'), '64M'])
		const m = fakeMachine(dataDir)
		const ports = {nbd: await freePort(), http: await freePort()}
		const run = (cmd, args) => Promise.resolve(execFileSync(cmd, args).toString())
		const kernel = Buffer.alloc(5000, 1)
		await mkdir(join(dataDir, 'netboot', 'loader'), {recursive: true})
		await writeFile(join(dataDir, 'netboot', 'loader', 'vmlinuz'), kernel)
		await writeFile(join(dataDir, 'netboot', 'loader', 'loader.img'), 'img')
		await writeFile(join(dataDir, 'netboot', 'loader', 'SHA256SUMS'), `${sha(kernel)}  vmlinuz\n${sha(Buffer.from('img'))}  loader.img\n`)
		const loader = {files: ['vmlinuz', 'loader.img'], base: null, sha256: null, maxBytes: 1e6}
		let enrolls = 0
		const images = createNetbootImages({
			dataDir,
			machineSource: async () => m.src,
			ports,
			run,
			loader,
			log: () => {},
			waitMs: {shutdown: 1000, poll: 1},
			enroll: async () => {
				enrolls += 1
				if (enrolls === 1) throw new Error('not ready')
				return {command: 'echo joined-ok', input: '-----BEGIN CERTIFICATE-----\nABC\n-----END CERTIFICATE-----\n'}
			},
		})
		try {
			await images.publish({machineId: 'vm1', name: 'Lab desktop'})
			const {images: list} = await waitJob(images)
			const id = list[0].id
			await images.startServing()
			const allowed = (mac) => {
				if (mac === 'aa:bb:cc:00:11:22') return {name: 'Desk One', account: {username: 'ada', hash: '$6$rounds=1$salt$hashed'}}
				if (mac === 'aa:bb:cc:00:11:33') return {name: 'Desk Two'}
				return null
			}
			const fromHere = {serverIp: '127.0.0.1', who: allowed, clientIp: '127.0.0.1', knownIp: '127.0.0.1'}
			assert.equal(await images.script(`modc/run/${id}/112233445566.ipxe`, fromHere), null, 'not an allowed computer')
			assert.equal(await images.script(`modc/run/${id}/aabbcc001122.ipxe`, {...fromHere, clientIp: '10.0.0.9', knownIp: '192.168.1.50'}), null, 'a different address does not get the script')
			const runText = await images.script(`modc/run/${id}/aabbcc001122.ipxe`, fromHere)
			const exportName = /modc\.nbd=127\.0\.0\.1:\d+:(run-[0-9a-f]{32})/.exec(runText)[1]
			assert.match(runText, /modc\.name=desk-one/)
			assert.equal(runText.includes('$6$'), false, 'the password hash is not in the start script')
			const again = await images.script(`modc/run/${id}/aabbcc001122.ipxe`, fromHere)
			assert.ok(again.includes(exportName), 'the same disk next time')
			const joinId = /modc\.join=([0-9a-f]+)/.exec(runText)[1]
			assert.ok(again.includes(`modc.join=${joinId}`), 'the same account ticket next time')
			assert.equal((await fetch(`http://127.0.0.1:${ports.http}/join/${joinId}`)).status, 404, 'a failed account is not used up')
			const joined = await fetch(`http://127.0.0.1:${ports.http}/join/${joinId}`)
			assert.equal(joined.status, 200)
			const bundle = await joined.text()
			assert.match(bundle, /ada/)
			assert.ok(bundle.includes(Buffer.from('echo joined-ok').toString('base64')))
			assert.equal(bundle.includes('plaintext'), false)
			assert.equal((await fetch(`http://127.0.0.1:${ports.http}/join/${joinId}`)).status, 404, 'the account bundle is one use')
			// The guard runs on this process's event loop, so the client has to be asynchronous.
			assert.equal((await fetch(`http://127.0.0.1:${ports.http}/claim/${exportName}`)).status, 204, 'the computer that has the export name claims its address')
			assert.equal((await fetch(`http://127.0.0.1:${ports.http}/claim/run-${'ab'.repeat(16)}`)).status, 404)
			const info = JSON.parse((await exec('qemu-img', ['info', '--output=json', `nbd://127.0.0.1:${ports.nbd}/${exportName}`], {timeout: 15_000})).stdout.toString())
			assert.equal(info['virtual-size'], 64 * 1024 * 1024)
			const moved = await images.script(`modc/run/${id}/aabbcc001122.ipxe`, {...fromHere, clientIp: '10.0.0.9', knownIp: '10.0.0.9'})
			assert.ok(moved.includes(exportName), 'this computer’s new address gets the same disk')
			let lost = ''
			try {
				await exec('qemu-img', ['info', '--output=json', `nbd://127.0.0.1:${ports.nbd}/${exportName}`], {timeout: 15_000})
			} catch (e) {
				lost = String(e.stderr ?? e.message)
			}
			assert.notEqual(lost, '', 'the previous address no longer opens the disk')
			// The image itself is shared read-only for installs.
			const inst = await images.script(`modc/install/${id}/aabbcc001122.ipxe`, fromHere)
			const base = /modc\.nbd=127\.0\.0\.1:\d+:(img-[0-9a-f]{32})/.exec(inst)[1]
			const inst2 = await images.script(`modc/install/${id}/aabbcc001133.ipxe`, {...fromHere, clientIp: '10.0.0.8', knownIp: '10.0.0.8'})
			assert.ok(inst2?.includes(base), 'a second computer can install the same image while the first still has it')
			if (has('qemu-io')) {
				let refused = ''
				try {
					await exec('qemu-io', ['-f', 'raw', '-c', 'write 0 512', `nbd://127.0.0.1:${ports.nbd}/${base}`], {timeout: 15_000})
				} catch (e) {
					refused = String(e.stderr ?? e.message)
				}
				assert.match(refused, /read.only|not permitted|Permission/i, 'the image itself is read-only')
			}
			const st = await images.status()
			assert.deepEqual(
				st.disks.map((d) => [d.mac, d.imageId, d.version]),
				[['aa:bb:cc:00:11:22', id, 1]],
			)
			// HTTP.
			const get = async (path) => {
				const r = await fetch(`http://127.0.0.1:${ports.http}${path}`)
				return [r.status, r.status === 200 ? (await r.arrayBuffer()).byteLength : 0]
			}
			assert.deepEqual(await get('/loader/vmlinuz'), [200, 5000])
			assert.deepEqual(await get('/loader/loader.img'), [200, 3])
			assert.deepEqual(await get('/loader/SHA256SUMS'), [404, 0])
			assert.deepEqual(await get(`/i/${id}/v1/disk.qcow2`), [404, 0])
			assert.deepEqual(await get('/loader/../images.json'), [404, 0])
			// A new version keeps the old one while a computer's disk builds on it; starting fresh lets it go.
			await images.publish({machineId: 'vm1', imageId: id})
			await waitJob(images)
			assert.ok(await stat(join(dataDir, 'netboot', 'images', id, 'v1', 'disk.qcow2')))
			assert.equal((await images.status()).disks[0].behind, true)
			await images.resetDisk({mac: 'aa:bb:cc:00:11:22', imageId: id})
			await assert.rejects(stat(join(dataDir, 'netboot', 'images', id, 'v1')))
			assert.deepEqual((await images.status()).disks, [])
		} finally {
			await images.stopServing()
		}
	})
})

test('the loader’s scripts are plain sh, and installing asks for the disk and ERASE first', async () => {
	for (const f of ['init', 'stage2-init', 'dhcp']) {
		const text = await readFile(new URL(`../netboot-loader/${f}`, import.meta.url), 'utf8')
		assert.match(text, /^#!\/usr\/bin\/dash\n/, `${f} runs in dash, so real tools win over busybox's applets`)
		execFileSync('sh', ['-n'], {input: text})
	}
	const init = await readFile(new URL('../netboot-loader/init', import.meta.url), 'utf8')
	const install = init.slice(init.indexOf('do_install() {'))
	assert.ok(install.indexOf('pick_disk') < install.indexOf('wipefs'), 'nothing is erased before the disk is picked')
	assert.match(init, /\[ "\$ok" = ERASE \] && return 0/)
	assert.match(init, /Cancelled\. Nothing was changed\./)
	assert.match(init, /http:\/\/\$\{HTTP\}\/join\/\$\{JOIN\}/)
	assert.match(init, /retry-join\.sh/)
	const retry = init.slice(init.indexOf('retry-join.sh'))
	assert.ok(retry.indexOf('/claim/${NBD_EXPORT}/${JOIN}') < retry.indexOf('/join/${JOIN}'), 'the installed system claims its new address before it asks for the account')
	assert.ok(init.indexOf('/claim/${NBD_EXPORT}') < init.indexOf('nbd-client'), 'the address is claimed before the disk is opened')
	const ident = init.slice(init.indexOf('identity() {'), init.indexOf('pick_disk() {'))
	assert.equal(ident.includes('= "$1" ] && return 0'), false, 'a disk that already has its machine id does not skip the account')
	assert.ok(ident.indexOf('rm -f "$R/var/lib/modc-netboot/joined"') > 0 && ident.indexOf('rm -f "$R/var/lib/modc-netboot/joined"') < ident.indexOf('> "$R/var/lib/modc-netboot/identity"'), 'a copied disk drops the account marker it inherited')
	assert.match(ident, /modc-netboot\/joined" 2>\/dev\/null\)" = "\$1"/, 'only this copy’s own marker counts as already created')
	assert.ok(ident.indexOf('modc-netboot/identity') < ident.indexOf('http://${HTTP}/join/${JOIN}'), 'the machine id is written before the account is fetched')
	assert.ok(ident.includes('"$joined" != 1') && ident.indexOf('"$joined" != 1') < ident.lastIndexOf('modc-netboot/joined'), 'a failed account is not marked done, so the next start tries again')
	assert.match(ident, /ConditionPathExists=!\/var\/lib\/modc-netboot\/joined/)
	assert.equal(ident.includes('ConditionPathExists=!/var/lib/modc-netboot/identity'), false)
	const stage2 = await readFile(new URL('../netboot-loader/stage2-init', import.meta.url), 'utf8')
	assert.ok(stage2.indexOf('/claim/${NBD_EXPORT}') < stage2.indexOf('nbd-client'))
	const build = await readFile(new URL('../scripts/build-netboot-loader.sh', import.meta.url), 'utf8')
	execFileSync('sh', ['-n'], {input: build})
	// Network: drivers kept uncompressed (compressed ones were refused when loaded in a batch at start,
	// network cards included), looked for again each round, and a report when there's still none.
	assert.ok(build.indexOf("-name '*.ko.zst' -exec zstd -q -d --rm") > 0 && build.indexOf("-name '*.ko.zst' -exec zstd") < build.indexOf('depmod -b /mnt/modc-o'))
	assert.match(build, /\/usr\/bin\/zstd; do/)
	const net = init.slice(init.indexOf('for round in'), init.indexOf('net_report() {'))
	assert.match(net, /link_up "\$i" \|\| continue/)
	assert.match(net, /xargs -r modprobe -q -b -a/)
	assert.match(init, /net_report\n\tdie "Take a photo of this screen for help/)
	assert.match(init, /A network card with no driver here/)
	assert.match(init, /Missing firmware: \$fw/)
	assert.match(init, /\*\.ko\.zst\) zstd -q -d --rm "\/run\/s2\$rel"/, 'the image’s own drivers too, in stage 2')
})

test('a disk stays with the address using it, and a shared image can be installed by more than one', () => {
	let t = 1_000
	const grants = createShareGrants({now: () => t, ttl: 1_000})
	assert.equal(grants.admit('run-abc', '192.168.1.10'), true)
	assert.equal(grants.allows('run-abc', '192.168.1.10'), true)
	assert.equal(grants.allows('run-abc', '192.168.1.11'), false)
	assert.equal(grants.admit('run-abc', '192.168.1.11'), false, 'a different address does not take a live grant')
	t = 3_000
	assert.equal(grants.allows('run-abc', '192.168.1.10'), true, 'the same address keeps the disk after the first grant would have expired')
	assert.equal(grants.admit('run-abc', '192.168.1.11'), false, 'using the disk refreshes it')
	t = 5_000
	assert.equal(grants.admit('run-abc', '192.168.1.11'), true, 'once the disk has been quiet, another address can have it')
	assert.equal(grants.claim('run-abc', '192.168.1.12'), true)
	assert.equal(grants.allows('run-abc', '192.168.1.12'), true)
	assert.equal(grants.allows('run-abc', '192.168.1.11'), false)
	assert.equal(grants.claim('run-missing', '192.168.1.12'), false)
	const tickets = new Map([
		['aa', {exportName: 'img-aaa', ip: '10.0.0.1', used: false}],
		['bb', {exportName: 'img-aaa', ip: '10.0.0.2', used: false}],
	])
	moveJoinTicket(tickets, 'img-aaa', '10.0.0.9', 'aa')
	assert.equal(tickets.get('aa').ip, '10.0.0.9')
	assert.equal(tickets.get('bb').ip, '10.0.0.2', 'a shared image does not move the other computer’s account')
	moveJoinTicket(tickets, 'img-aaa', '10.0.0.8')
	assert.equal(tickets.get('bb').ip, '10.0.0.2')
	tickets.delete('bb')
	moveJoinTicket(tickets, 'img-aaa', '10.0.0.7')
	assert.equal(tickets.get('aa').ip, '10.0.0.7', 'the one ticket on a private disk follows the claim')
	assert.equal(grants.admit('img-aaa', '192.168.1.10', {shared: true}), true)
	assert.equal(grants.admit('img-aaa', '192.168.1.11', {shared: true}), true)
	assert.equal(grants.allows('img-aaa', '192.168.1.10'), true)
	assert.equal(grants.allows('img-aaa', '192.168.1.11'), true)
	assert.equal(grants.allows('img-aaa', '192.168.1.12'), false)
	const saved = grants.snapshot()
	assert.deepEqual(
		saved.find((r) => r.name === 'run-abc'),
		{name: 'run-abc', ip: '192.168.1.12'},
	)
	assert.deepEqual(saved.find((r) => r.name === 'img-aaa').ips.sort(), ['192.168.1.10', '192.168.1.11'])
	const real = `run-${'ab'.repeat(16)}`
	const shared = `img-${'cd'.repeat(16)}`
	grants.clear()
	t = 9_000
	grants.restore([
		{name: real, ip: '192.168.1.12'},
		{name: shared, shared: true, ips: ['192.168.1.10', '192.168.1.11', '0.0.0.0']},
		{name: '../etc/passwd', ip: '10.0.0.1'},
		{name: 'run-nope', ip: '10.0.0.2'},
	])
	assert.equal(grants.allows(real, '192.168.1.12'), true, 'a restart keeps the disk with the address that had it')
	assert.equal(grants.allows(shared, '192.168.1.10'), true, 'a shared image is kept for each address that had it')
	assert.equal(grants.allows(shared, '192.168.1.11'), true)
	assert.equal(grants.allows('../etc/passwd', '10.0.0.1'), false)
	assert.equal(grants.allows('run-nope', '10.0.0.2'), false)
	t = 9_500
	assert.equal(grants.admit(real, '192.168.1.13'), false, 'a restored grant starts its quiet time again')
})

test('an unfinished join ticket is kept, and a full list refuses a new one', () => {
	const tickets = new Map()
	for (let i = 0; i < 64; i++) tickets.set(String(i).padStart(2, '0'), {used: false, mac: `m${i}`, exportName: 'run-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', username: 'ada', ip: '192.168.1.10', at: 1_000})
	assert.equal(reserveJoinTicket(tickets, {mac: 'new', exportName: 'run-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', username: 'bea', ip: '192.168.1.20', now: () => 2_000, ttl: 10_000}), null)
	assert.equal(tickets.size, 64, 'an unfinished ticket is not dropped to make room')
	assert.equal(reserveJoinTicket(tickets, {mac: 'm0', exportName: 'run-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', username: 'ada', ip: '192.168.1.30', now: () => 2_000, ttl: 10_000}), '00')
	assert.equal(tickets.get('00').ip, '192.168.1.30', 'the same computer keeps its ticket, at its new address')
	tickets.delete('01')
	tickets.set('old', {used: true, mac: 'm0', exportName: 'run-cccccccccccccccccccccccccccccccc', username: 'ada', ip: '192.168.1.10', at: 1_000})
	assert.equal(reserveJoinTicket(tickets, {mac: 'fresh', exportName: 'run-cccccccccccccccccccccccccccccccc', username: 'ada', ip: '192.168.1.40', now: () => 2_000, ttl: 10_000}), '')
	assert.equal(tickets.has('old'), false, 'a finished ticket makes room')
})

test('the NBD handshake yields the export name', () => {
	const flags = Buffer.alloc(4)
	const opt = (option, payload) => {
		const body = Buffer.from(payload)
		const buf = Buffer.alloc(16 + body.length)
		buf.write('IHAVEOPT', 0)
		buf.writeUInt32BE(option, 8)
		buf.writeUInt32BE(body.length, 12)
		body.copy(buf, 16)
		return buf
	}
	const name = Buffer.from('run-abc')
	assert.equal(nbdExportName(Buffer.concat([flags, opt(1, name)])), 'run-abc')
	const go = Buffer.alloc(4 + name.length)
	go.writeUInt32BE(name.length, 0)
	name.copy(go, 4)
	const goOpt = opt(7, go)
	assert.equal(nbdExportName(Buffer.concat([flags, goOpt])), 'run-abc')
	assert.equal(nbdExportName(Buffer.concat([flags, goOpt]).subarray(0, 12)), null, 'an unfinished handshake waits')
	assert.equal(nbdExportName(Buffer.concat([Buffer.alloc(4), Buffer.from('NOTAMAGICHEADER!!')])), '')
})

test('the disk guard forwards only a granted export from the granted address', async () => {
	const seen = []
	const upstream = net.createServer((socket) => {
		const chunks = []
		seen.push(chunks)
		socket.write(Buffer.concat([Buffer.from('NBDMAGICIHAVEOPT'), Buffer.from([0, 1])]))
		socket.on('data', (b) => {
			chunks.push(b)
			const all = Buffer.concat(chunks)
			// Option 11 is answered before the client names the export. A real server does this too.
			if (!socket.replied && all.includes(Buffer.from([0x00, 0x00, 0x00, 0x0b, 0x00, 0x00, 0x00, 0x00]))) {
				socket.replied = true
				const meta = Buffer.alloc(24)
				meta.writeBigUInt64BE(0x0003e889045565a9n, 0)
				meta.writeUInt32BE(11, 8)
				meta.writeUInt32BE(4, 12)
				meta.writeUInt32BE(4, 16)
				meta.write('meta', 20)
				const ack = Buffer.alloc(20)
				ack.writeBigUInt64BE(0x0003e889045565a9n, 0)
				ack.writeUInt32BE(11, 8)
				ack.writeUInt32BE(1, 12)
				socket.write(Buffer.concat([meta, ack]))
			}
		})
	})
	await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve))
	const grants = createShareGrants()
	grants.admit('run-ok', '127.0.0.1')
	const port = await freePort()
	const guard = await createNbdGuard({port, host: '127.0.0.1', upstreamPort: upstream.address().port, allows: (name, ip) => grants.allows(name, ip)})
	const handshake = (exportName) => {
		const body = Buffer.from(exportName)
		const opt = Buffer.alloc(16 + body.length)
		opt.write('IHAVEOPT', 0)
		opt.writeUInt32BE(1, 8)
		opt.writeUInt32BE(body.length, 12)
		body.copy(opt, 16)
		return Buffer.concat([Buffer.alloc(4), opt])
	}
	try {
		const denied = net.connect(port, '127.0.0.1')
		await new Promise((resolve, reject) => {
			denied.once('data', () => denied.write(handshake('nope')))
			denied.once('close', resolve)
			denied.once('error', reject)
			setTimeout(() => reject(new Error('the refused connection stayed open')), 2000)
		})
		await new Promise((r) => setTimeout(r, 30))
		assert.equal(Buffer.concat(seen[0] ?? []).includes('nope'), false, 'a refused export is not forwarded')
		const ok = net.connect(port, '127.0.0.1')
		const early = Buffer.alloc(16)
		early.write('IHAVEOPT', 0)
		early.writeUInt32BE(11, 8)
		await new Promise((resolve, reject) => {
			let stage = 0
			let got = 0
			ok.on('data', (b) => {
				got += b.length
				if (stage === 0 && got >= 18) {
					stage = 1
					ok.write(Buffer.concat([Buffer.alloc(4), early]))
					return
				}
				// Greeting plus both replies. The export name is sent only after the ack.
				if (stage === 1 && got >= 18 + 44) {
					stage = 2
					ok.write(handshake('run-ok').subarray(4))
				}
			})
			const check = setInterval(() => {
				if (Buffer.concat(seen.at(-1) ?? []).includes('run-ok')) {
					clearInterval(check)
					ok.end()
					resolve()
				}
			}, 20)
			ok.once('error', (e) => {
				clearInterval(check)
				reject(e)
			})
			setTimeout(() => {
				clearInterval(check)
				reject(new Error('the granted export was not forwarded'))
			}, 2000)
		})
	} finally {
		await guard.close()
		await new Promise((resolve) => upstream.close(resolve))
	}
})

test('the disk guard does not list export names, and asking about one export does not open another', async () => {
	const seen = []
	const upstream = net.createServer((socket) => {
		const chunks = []
		seen.push(chunks)
		socket.write(Buffer.concat([Buffer.from('NBDMAGICIHAVEOPT'), Buffer.from([0, 1])]))
		socket.on('data', (b) => {
			chunks.push(b)
			const all = Buffer.concat(chunks)
			if (!socket.replied && all.length >= 4 + 16 && all.readUInt32BE(4 + 8) === 6) {
				socket.replied = true
				const ack = Buffer.alloc(20)
				ack.writeBigUInt64BE(0x3e8890457a1cn, 0)
				ack.writeUInt32BE(6, 8)
				ack.writeUInt32BE(1, 12)
				socket.write(ack)
			}
		})
	})
	await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve))
	const grants = createShareGrants()
	grants.admit('run-ok', '127.0.0.1')
	const port = await freePort()
	const guard = await createNbdGuard({port, host: '127.0.0.1', upstreamPort: upstream.address().port, allows: (name, ip) => grants.allows(name, ip)})
	const option = (code, body) => {
		const opt = Buffer.alloc(16 + body.length)
		opt.write('IHAVEOPT', 0)
		opt.writeUInt32BE(code, 8)
		opt.writeUInt32BE(body.length, 12)
		body.copy(opt, 16)
		return opt
	}
	const named = (code, name) => {
		const body = Buffer.alloc(4 + name.length)
		body.writeUInt32BE(name.length, 0)
		Buffer.from(name).copy(body, 4)
		return option(code, body)
	}
	try {
		const list = net.connect(port, '127.0.0.1')
		const listed = await new Promise((resolve, reject) => {
			const got = []
			list.on('data', (b) => got.push(b))
			list.once('data', () => list.write(Buffer.concat([Buffer.alloc(4), option(3, Buffer.alloc(0))])))
			const check = setInterval(() => {
				const buf = Buffer.concat(got)
				if (buf.length >= 18 + 20) {
					clearInterval(check)
					resolve(buf.subarray(18, 38))
				}
			}, 20)
			list.once('error', (e) => {
				clearInterval(check)
				reject(e)
			})
			setTimeout(() => {
				clearInterval(check)
				reject(new Error('the list request was not answered'))
			}, 2000)
		})
		assert.equal(listed.readBigUInt64BE(0), 0x3e889045565a9n, 'NBD_OPT_REPLY_MAGIC')
		assert.equal(listed.readUInt32BE(8), 3)
		assert.equal(listed.readUInt32BE(12), 1, 'a list is an empty acknowledgement')
		await new Promise((r) => setTimeout(r, 30))
		assert.equal(Buffer.concat(seen[0] ?? []).includes('IHAVEOPT'), false, 'the list is not sent to the disk server')
		list.end()
		const info = net.connect(port, '127.0.0.1')
		await new Promise((resolve, reject) => {
			let stage = 0
			let got = 0
			info.on('data', (b) => {
				got += b.length
				if (stage === 0 && got >= 18) {
					stage = 1
					info.write(Buffer.concat([Buffer.alloc(4), named(6, 'run-ok')]))
					return
				}
				if (stage === 1 && got >= 18 + 20) {
					stage = 2
					info.write(named(7, 'nope'))
				}
			})
			info.once('close', resolve)
			info.once('error', reject)
			setTimeout(() => reject(new Error('asking about one export left the connection open for another')), 2000)
		})
		await new Promise((r) => setTimeout(r, 30))
		const forwarded = Buffer.concat(seen.at(-1) ?? [])
		assert.equal(forwarded.includes('run-ok'), true, 'the export it was allowed to ask about is forwarded')
		assert.equal(forwarded.includes('nope'), false, 'a later export it was not given is not forwarded')
	} finally {
		await guard.close()
		await new Promise((resolve) => upstream.close(resolve))
	}
})

test('the join script creates the account and a one-time connector join', async () => {
	await withDir(async (dir) => {
		const hash = '$6$rounds=1$salt$hashed'
		const script = joinScript({username: 'ada', hash, command: 'echo joined-ok', input: '-----BEGIN CERTIFICATE-----\nABC\n-----END CERTIFICATE-----\n'})
		assert.equal(script.includes('secret-password'), false)
		const root = join(dir, 'root')
		await mkdir(join(root, 'etc'), {recursive: true})
		await writeFile(join(root, 'etc', 'group'), 'sudo:x:27:\nwheel:x:10:bob\n')
		const file = join(dir, 'join.sh')
		await writeFile(file, script, {mode: 0o755})
		execFileSync('sh', [file, root])
		execFileSync('sh', [file, root])
		const passwd = await readFile(join(root, 'etc', 'passwd'), 'utf8')
		assert.equal(passwd.split('\n').filter((l) => l.startsWith('ada:')).length, 1)
		assert.match(passwd, /^ada:x:1000:1000:ada:\/home\/ada:\/bin\/bash$/m)
		const shadow = await readFile(join(root, 'etc', 'shadow'), 'utf8')
		assert.ok(shadow.includes(`ada:${hash}:`))
		assert.equal(shadow.split('\n').filter((l) => l.startsWith('ada:')).length, 1)
		const group = await readFile(join(root, 'etc', 'group'), 'utf8')
		assert.match(group, /^sudo:x:27:ada$/m)
		assert.match(group, /^wheel:x:10:bob,ada$/m)
		const unit = await readFile(join(root, 'etc', 'systemd', 'system', 'modc-join.service'), 'utf8')
		assert.match(unit, /^ExecStart=\/bin\/sh \/home\/ada\/\.config\/modc-join\/run\.sh$/m)
		assert.doesNotMatch(unit, /^User=/m, 'the join starts as root so it can open a session, then runs the installer as the user')
		await stat(join(root, 'var', 'lib', 'systemd', 'linger', 'ada'))
		const sudoers = await readFile(join(root, 'etc', 'sudoers.d', 'modc-join'), 'utf8')
		assert.match(sudoers, /^ada ALL=\(root\) NOPASSWD: \/usr\/bin\/loginctl enable-linger ada, \/bin\/loginctl enable-linger ada\n$/)
		const run = await readFile(join(root, 'home', 'ada', '.config', 'modc-join', 'run.sh'), 'utf8')
		assert.match(run, /trap 'rm -f \/etc\/sudoers\.d\/modc-join' EXIT/)
		assert.match(run, /systemctl start "user@\$\{uid\}\.service"/)
		assert.match(run, /su -s \/bin\/sh "\$U"/)
		execFileSync('sh', ['-n', join(root, 'home', 'ada', '.config', 'modc-join', 'run.sh')])
		const cmd = Buffer.from((await readFile(join(root, 'home', 'ada', '.config', 'modc-join', 'cmd.b64'), 'utf8')).trim(), 'base64').toString()
		assert.equal(cmd, 'echo joined-ok')
		const ca = Buffer.from((await readFile(join(root, 'home', 'ada', '.config', 'modc-join', 'ca.b64'), 'utf8')).trim(), 'base64').toString()
		assert.match(ca, /BEGIN CERTIFICATE/)
		execFileSync('sh', ['-n', file])
		const locked = join(dir, 'locked')
		await mkdir(join(locked, 'etc'), {recursive: true})
		await chmod(join(locked, 'etc'), 0o500)
		let status = 0
		try {
			execFileSync('sh', [file, locked], {stdio: 'ignore'})
		} catch (e) {
			status = e.status ?? 1
		} finally {
			await chmod(join(locked, 'etc'), 0o755)
		}
		assert.notEqual(status, 0, 'a disk that cannot be written must not count as joined')
	})
})

test('Save as a machine: a computer’s disk on this server, made standalone, becomes a new machine here', {skip: !has('qemu-img')}, async () => {
	await withDir(async (dataDir) => {
		const nb = join(dataDir, 'netboot')
		const base = join(nb, 'images', '0123456789', 'v1')
		await mkdir(base, {recursive: true})
		await mkdir(join(nb, 'disks'), {recursive: true})
		execFileSync('qemu-img', ['create', '-q', '-f', 'qcow2', join(base, 'disk.qcow2'), '64M'])
		execFileSync('qemu-io', ['-c', 'write -P 0x11 0 1M', join(base, 'disk.qcow2')], {stdio: 'ignore'})
		const disk = join(nb, 'disks', 'aabbccddeeff-0123456789.qcow2')
		execFileSync('qemu-img', ['create', '-q', '-f', 'qcow2', '-b', join(base, 'disk.qcow2'), '-F', 'qcow2', disk])
		execFileSync('qemu-io', ['-c', 'write -P 0x22 2M 1M', disk], {stdio: 'ignore'})
		const tok = 'a'.repeat(32)
		await writeFile(join(nb, 'images.json'), JSON.stringify({images: [{id: '0123456789', name: 'Omarchy', machineId: 'vm1', os: 'Linux', firmware: 'efi', versions: [{v: 1, at: 1, token: tok, args: []}]}], disks: [{mac: 'aabbccddeeff', imageId: '0123456789', v: 1, token: tok, at: 1}]}))
		const sunk = []
		let refuse = null
		const machineSink = async (spec) => {
			if (refuse) throw new Error(refuse)
			const info = JSON.parse(execFileSync('qemu-img', ['info', '--output=json', spec.file]).toString())
			const check = (off, byte) => execFileSync('qemu-io', ['-c', `read -P ${byte} ${off} 1M`, spec.file]).toString()
			sunk.push({...spec, backing: info['backing-filename'] ?? null, old: check('0', '0x11'), changed: check('2M', '0x22')})
			await rm(spec.file) // the new machine takes the file, as machines.netbootSink does
		}
		const images = createNetbootImages({dataDir, machineSink, ports: {nbd: 1, http: 2}, loader: {files: [], base: null}, log: () => {}})
		await assert.rejects(images.saveDisk({mac: 'aa:bb:cc:dd:ee:00', imageId: '0123456789', name: 'Laptop'}), /no disk on this server/)
		await assert.rejects(images.saveDisk({mac: 'aa:bb:cc:dd:ee:ff', imageId: '0123456789', name: ''}), /name/)
		await images.saveDisk({mac: 'aa:bb:cc:dd:ee:ff', imageId: '0123456789', name: 'Laptop (Omarchy)'})
		let st
		for (let i = 0; i < 200 && !(st = await images.status()).saving.done; i++) await new Promise((r) => setTimeout(r, 25))
		assert.equal(st.saving.error, null)
		assert.equal(st.saving.name, 'Laptop (Omarchy)')
		assert.equal(sunk.length, 1)
		assert.equal(sunk[0].name, 'Laptop (Omarchy)')
		assert.equal(sunk[0].firmware, 'efi')
		assert.equal(sunk[0].like, 'vm1', 'set up like the machine its image came from')
		assert.equal(sunk[0].backing, null, 'standalone: the image is folded in')
		assert.doesNotMatch(sunk[0].old, /Pattern verification failed/, 'the image’s own data came along')
		assert.doesNotMatch(sunk[0].changed, /Pattern verification failed/, 'what the computer changed came along')
		assert.ok((await stat(disk)).isFile(), 'the computer keeps its own disk here')
		// A machine that can't be made: the copy is cleared away and the reason is shown.
		refuse = 'A machine with that name already exists'
		await images.saveDisk({mac: 'aa:bb:cc:dd:ee:ff', imageId: '0123456789', name: 'Laptop (Omarchy)'})
		for (let i = 0; i < 200 && !(st = await images.status()).saving.done; i++) await new Promise((r) => setTimeout(r, 25))
		assert.equal(st.saving.error, 'A machine with that name already exists')
		const { readdir: rd } = await import('node:fs/promises')
		assert.deepEqual((await rd(join(nb, 'disks'))).filter((f) => f.includes('.save-')), [], 'no copy left behind')
	})
})

test('the loader finds paths inside a system whose /bin, /sbin and /lib are links into /usr (Arch, Omarchy), without calling itself forever', {skip: !has('dash')}, async () => {
	await withDir(async (dir) => {
		const init = await readFile(new URL('../netboot-loader/init', import.meta.url), 'utf8')
		const fn = init.slice(init.indexOf('inroot() {'), init.indexOf('\n}\n', init.indexOf('inroot() {')) + 3)
		assert.doesNotMatch(fn, /inroot "/, 'no recursion')
		assert.doesNotMatch(fn, /dirname/, 'busybox’s dirname keeps "//"')
		const r = join(dir, 'root')
		for (const d of ['usr/bin', 'usr/lib/systemd', 'usr/lib/modules/6.12.1-arch1-1', 'etc', 'nix/store/abc-system', 'nix/var/nix/profiles']) await mkdir(join(r, d), {recursive: true})
		await writeFile(join(r, 'usr/lib/systemd/systemd'), '')
		const ln = (target, at) => execFileSync('ln', ['-s', target, join(r, at)])
		ln('usr/bin', 'bin')
		ln('usr/bin', 'sbin')
		ln('usr/lib', 'lib')
		ln('usr/lib', 'lib64')
		ln('bin', 'usr/sbin')
		ln('lib', 'usr/lib64')
		ln('../lib/systemd/systemd', 'usr/bin/init')
		ln('/nix/store/abc-system', 'nix/var/nix/profiles/system')
		ln('loop-b', 'loop-a')
		ln('loop-a', 'loop-b')
		ln('/', 'to-root')
		const at = (p) => execFileSync('dash', ['-c', `${fn}\ninroot "$1" "$2"`, 'x', r, p], {timeout: 5000}).toString().trim()
		assert.equal(at('/sbin/init'), '/usr/lib/systemd/systemd')
		assert.equal(at('/bin/init'), '/usr/lib/systemd/systemd')
		assert.equal(at('/lib/modules'), '/usr/lib/modules')
		assert.equal(at('/lib/modules/6.12.1-arch1-1'), '/usr/lib/modules/6.12.1-arch1-1')
		assert.equal(at('/usr/sbin/../lib64/systemd/./systemd'), '/usr/lib/systemd/systemd')
		assert.equal(at('//etc//os-release'), '/etc/os-release')
		assert.equal(at('/nix/var/nix/profiles/system/kernel'), '/nix/store/abc-system/kernel', 'absolute links stay inside the system')
		assert.equal(at('/to-root/etc'), '/etc')
		assert.equal(at('/'), '/')
		assert.equal(at('/../../etc'), '/etc', 'never above the system’s root')
		assert.match(at('/loop-a/x'), /^\/loop-[ab]\/x$/, 'a link loop ends')
	})
})

test('a computer that restarted under its image’s own kernel gets the loader’s kernel next time', {skip: !has('qemu-storage-daemon') || !has('qemu-img')}, async () => {
	await withDir(async (dataDir) => {
		const nb = join(dataDir, 'netboot')
		await mkdir(join(nb, 'loader'), {recursive: true})
		const kernel = Buffer.from('k')
		await writeFile(join(nb, 'loader', 'vmlinuz'), kernel)
		await writeFile(join(nb, 'loader', 'loader.img'), 'img')
		await writeFile(join(nb, 'loader', 'SHA256SUMS'), `${sha(kernel)}  vmlinuz\n${sha(Buffer.from('img'))}  loader.img\n`)
		const base = join(nb, 'images', '0123456789', 'v1')
		await mkdir(base, {recursive: true})
		execFileSync('qemu-img', ['create', '-q', '-f', 'qcow2', join(base, 'disk.qcow2'), '16M'])
		const tok = 'b'.repeat(32)
		await writeFile(join(nb, 'images.json'), JSON.stringify({images: [{id: '0123456789', name: 'Omarchy', machineId: null, os: 'Linux', firmware: 'efi', versions: [{v: 1, at: 1, token: 'a'.repeat(32), args: []}]}], disks: []}))
		const ports = {nbd: await freePort(), http: await freePort()}
		const images = createNetbootImages({dataDir, ports, loader: {files: ['vmlinuz', 'loader.img'], base: null, sha256: null, maxBytes: 1e6}, log: () => {}})
		await images.startServing()
		try {
			const who = () => ({name: 'laptop'})
			const ask = () => images.script('modc/run/0123456789/aabbccddeeff.ipxe', {serverIp: '127.0.0.1', who, clientIp: '127.0.0.1', knownIp: '127.0.0.1'})
			const first = await ask()
			const id = /modc\.note=http:\/\/127\.0\.0\.1:\d+\/note\/([0-9a-f]{16})/.exec(first)?.[1]
			assert.ok(id, 'the loader is told where to say how it went')
			assert.doesNotMatch(first, /modc\.kernel=loader/, 'first: the image’s own kernel')
			const note = (step) => fetch(`http://127.0.0.1:${ports.http}/note/${id}/${step}`).then((r) => r.status)
			assert.equal(await note('kexec'), 204)
			// It never said it came up, and asked again: it restarted.
			assert.match(await ask(), /modc\.kernel=loader/)
			assert.equal(await note('up-loader'), 204)
			assert.match(await ask(), /modc\.kernel=loader/, 'stays on the loader’s kernel')
			// Its own kernel came up (say after an update of the image): back to it.
			assert.equal(await note('up'), 204)
			assert.doesNotMatch(await ask(), /modc\.kernel=loader/)
			assert.equal(await note('failed'), 204)
			assert.match(await ask(), /modc\.kernel=loader/, 'its start-up failed under its own kernel')
			for (const bad of [`/note/${id}/reboot`, '/note/xyz/up', `/note/${id}`, `/note/${id}/up/x`]) assert.equal((await fetch(`http://127.0.0.1:${ports.http}${bad}`)).status, 404, bad)
		} finally {
			await images.stopServing()
		}
	})
})

test('the loader starts the image’s kernel the file-based way first, shows its messages, and notes how it went', async () => {
	const init = await readFile(new URL('../netboot-loader/init', import.meta.url), 'utf8')
	const stage2 = await readFile(new URL('../netboot-loader/stage2-init', import.meta.url), 'utf8')
	assert.match(init, /kexec -s -l \/run\/kernel --initrd=\/run\/s2\.img --command-line="\$KCMD" 2>\/dev\/null \|\| kexec -l \/run\/kernel --initrd=\/run\/s2\.img --command-line="\$KCMD"/)
	assert.match(init, /KCMD="\$KARGS\$CONSOLES rdinit=\/init ro\$\{NOTE:\+ modc\.note=\$NOTE\}"/)
	assert.ok(init.indexOf('note kexec') < init.indexOf('kexec -e'))
	assert.match(init, /if \[ "\$KERNEL_PICK" = loader \]; then/)
	assert.match(init, /note up-loader\n\texec switch_root/)
	assert.match(stage2, /note up\nexec switch_root \/newroot/)
	assert.match(stage2, /fail\(\) \{\n\tnote failed/)
	assert.doesNotMatch(stage2, /read -r -t 60 _/, 'no restart a minute later')
	for (const t of [init, stage2]) assert.match(t, /case "\$NOTE" in http:\/\/\[0-9\]\*:\[0-9\]\*\/note\/\[0-9a-f\]\*\) ;; \*\) NOTE="" ;; esac/)
	const script = imageScript({serverIp: '192.168.25.80', httpPort: 8069, nbdPort: 10809, exportName: 'x', mode: 'run', name: 'n', id: 'abcdef0123456789', label: 'L', note: true, loaderKernel: true})
	assert.match(script, / modc\.note=http:\/\/192\.168\.25\.80:8069\/note\/abcdef0123456789 modc\.kernel=loader BOOTIF=/)
	assert.doesNotMatch(imageScript({serverIp: '192.168.25.80', httpPort: 8069, nbdPort: 10809, exportName: 'x', mode: 'install', name: 'n', id: 'zz', label: 'L', note: true}), /modc\.note/)
})

test('disk sharing left running from before a restart is ended, and something else on the port is named', {skip: !has('qemu-storage-daemon')}, async () => {
	await withDir(async (dataDir) => {
		const {spawn} = await import('node:child_process')
		const nb = join(dataDir, 'netboot')
		await mkdir(join(nb, 'loader'), {recursive: true})
		const kernel = Buffer.from('k')
		await writeFile(join(nb, 'loader', 'vmlinuz'), kernel)
		await writeFile(join(nb, 'loader', 'loader.img'), 'img')
		await writeFile(join(nb, 'loader', 'SHA256SUMS'), `${sha(kernel)}  vmlinuz\n${sha(Buffer.from('img'))}  loader.img\n`)
		const loader = {files: ['vmlinuz', 'loader.img'], base: null, sha256: null, maxBytes: 1e6}
		const ports = {nbd: await freePort(), http: await freePort()}
		const qmpPath = join(nb, 'disks.qmp')
		// What an earlier start of the service left running: its own control socket, its port.
		const stray = spawn('qemu-storage-daemon', ['--nbd-server', `addr.type=inet,addr.host=0.0.0.0,addr.port=${ports.nbd},max-connections=128`, '--chardev', `socket,id=qmp,path=${qmpPath},server=on,wait=off`, '--monitor', 'chardev=qmp'], {stdio: 'ignore', detached: true})
		stray.unref()
		const strayExit = new Promise((r) => stray.once('exit', r))
		for (let i = 0; i < 50 && !(await stat(qmpPath).catch(() => null)); i++) await new Promise((r) => setTimeout(r, 100))
		const logs = []
		const images = createNetbootImages({dataDir, ports, loader, log: (m) => logs.push(m)})
		try {
			await images.startServing()
			await strayExit
			assert.ok(logs.some((l) => l.includes(`ended disk sharing left running from before (${stray.pid})`)))
			assert.equal(images.isServing(), true)
		} finally {
			await images.stopServing()
			try {
				process.kill(stray.pid, 'SIGKILL')
			} catch {
				/* gone */
			}
		}
		// Something that isn't ours on the port is left alone, and named.
		const other = net.createServer().listen(ports.nbd, '0.0.0.0')
		await new Promise((r) => other.once('listening', r))
		try {
			const again = createNetbootImages({dataDir, ports: {...ports, http: await freePort()}, loader, log: () => {}})
			await assert.rejects(again.startServing(), new RegExp(`Something else on this server already uses port ${ports.nbd}`))
		} finally {
			other.close()
		}
	})
})

test('an install ticket outlives the two-hour disk grant and is dropped after a day', () => {
	assert.equal(TICKET_MS, 24 * 60 * 60 * 1000)
	const grant = 2 * 60 * 60 * 1000
	const exportName = `run-${'a'.repeat(32)}`
	const fields = {used: false, mac: 'm', exportName, username: 'ada', ip: '192.168.1.10', at: 0}
	const live = new Map([['aa', {...fields}]])
	assert.equal(reserveJoinTicket(live, {mac: 'm', exportName, username: 'ada', ip: '192.168.1.11', now: () => grant + 1}), 'aa')
	assert.equal(live.get('aa').ip, '192.168.1.11', 'still the same ticket after the disk grant would have expired')
	const stale = new Map([['aa', {...fields}]])
	assert.equal(reserveJoinTicket(stale, {mac: 'fresh', exportName: `run-${'b'.repeat(32)}`, username: 'bea', ip: '192.168.1.20', now: () => TICKET_MS + 1}), '')
	assert.equal(stale.has('aa'), false, 'a day later the unfinished ticket is dropped')
})

test('a socket which ended before read() does not hang', async () => {
	const server = net.createServer((socket) => socket.end())
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
	const socket = net.connect(server.address().port, '127.0.0.1')
	try {
		await new Promise((resolve, reject) => {
			socket.once('end', resolve)
			socket.once('error', reject)
		})
		assert.equal(socket.readableEnded, true)
		const result = await Promise.race([
			byteReader(socket).read(4).then(
				() => 'resolved',
				(e) => e,
			),
			new Promise((resolve) => setTimeout(() => resolve('hung'), 500)),
		])
		assert.ok(result instanceof Error, 'the read fails instead of waiting')
		assert.match(result.message, /closed/)
	} finally {
		socket.destroy()
		await new Promise((resolve) => server.close(resolve))
	}
})

test('a closed handshake does not leave the disk connection open', async () => {
	let upstreamClosed = false
	const upstream = net.createServer((socket) => {
		socket.on('close', () => {
			upstreamClosed = true
		})
		socket.end(Buffer.concat([Buffer.from('NBDMAGICIHAVEOPT'), Buffer.from([0, 1])]))
	})
	await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve))
	const port = await freePort()
	const guard = await createNbdGuard({port, host: '127.0.0.1', upstreamPort: upstream.address().port, allows: () => true})
	const client = net.connect(port, '127.0.0.1')
	try {
		await new Promise((resolve, reject) => {
			client.once('data', () => {
				client.end(Buffer.alloc(4))
				resolve()
			})
			client.once('error', reject)
			setTimeout(() => reject(new Error('the guard sent no greeting')), 1000)
		})
		const result = await Promise.race([
			new Promise((resolve) => {
				const check = setInterval(() => {
					if (upstreamClosed) {
						clearInterval(check)
						resolve('closed')
					}
				}, 20)
			}),
			new Promise((resolve) => setTimeout(() => resolve('hung'), 1000)),
		])
		assert.equal(result, 'closed')
	} finally {
		client.destroy()
		await guard.close()
		await new Promise((resolve) => upstream.close(resolve))
	}
})

const HASH = '$6$rounds=1$salt$hashed'
const COMMAND = 'echo ticket-secret-token'
const INPUT = 'CERTDATA'
const qemuShare = has('qemu-storage-daemon') && has('qemu-img')

async function shareImages(dataDir, opts) {
	const nb = join(dataDir, 'netboot')
	await mkdir(join(nb, 'loader'), {recursive: true})
	const kernel = Buffer.from('k')
	await writeFile(join(nb, 'loader', 'vmlinuz'), kernel)
	await writeFile(join(nb, 'loader', 'loader.img'), 'img')
	await writeFile(join(nb, 'loader', 'SHA256SUMS'), `${sha(kernel)}  vmlinuz\n${sha(Buffer.from('img'))}  loader.img\n`)
	const base = join(nb, 'images', '0123456789', 'v1')
	await mkdir(base, {recursive: true})
	if (!(await stat(join(base, 'disk.qcow2')).catch(() => null))) execFileSync('qemu-img', ['create', '-q', '-f', 'qcow2', join(base, 'disk.qcow2'), '16M'])
	const state = join(nb, 'images.json')
	if (!(await stat(state).catch(() => null))) await writeFile(state, JSON.stringify({images: [{id: '0123456789', name: 'Omarchy', machineId: null, os: 'Linux', firmware: 'efi', versions: [{v: 1, at: 1, token: 'a'.repeat(32), args: []}]}], disks: []}))
	const ports = {nbd: await freePort(), http: await freePort()}
	const loader = {files: ['vmlinuz', 'loader.img'], base: null, sha256: null, maxBytes: 1e6}
	const images = createNetbootImages({dataDir, ports, loader, ...opts})
	await images.startServing()
	return {images, ports}
}

test('an install account outlives the disk grant and is still redeemed after a restart', {skip: !qemuShare}, async () => {
	await withDir(async (dataDir) => {
		let now = 1_000_000_000
		const logs = []
		let enrolls = 0
		let hold = null
		const enroll = async () => {
			enrolls += 1
			if (hold) await hold
			return {command: COMMAND, input: INPUT}
		}
		const opts = {now: () => now, enroll, log: (m) => logs.push(String(m))}
		const who = (mac) => {
			if (mac === 'aa:bb:cc:00:11:22') return {name: 'Ada', account: {username: 'ada', hash: HASH}}
			if (mac === 'aa:bb:cc:00:11:33') return {name: 'Bea', account: {username: 'bea', hash: HASH}}
			if (mac === 'aa:bb:cc:00:11:55') return {name: 'Cam', account: {username: 'cam', hash: HASH}}
			return null
		}
		const ask = (images, hex) => images.script(`modc/run/0123456789/${hex}.ipxe`, {serverIp: '127.0.0.1', who, clientIp: '127.0.0.1', knownIp: '127.0.0.1'})
		const first = await shareImages(dataDir, opts)
		try {
			const ada = await ask(first.images, 'aabbcc001122')
			const adaId = /modc\.join=([0-9a-f]+)/.exec(ada)[1]
			assert.equal((await stat(join(dataDir, 'netboot', 'tickets.json'))).mode & 0o777, 0o600)
			now += 2 * 60 * 60 * 1000 + 1
			const late = await fetch(`http://127.0.0.1:${first.ports.http}/join/${adaId}`)
			assert.equal(late.status, 200, 'past the two-hour disk grant, the account is still issued')
			await late.text()
			assert.equal(enrolls, 1)
			const bea = await ask(first.images, 'aabbcc001133')
			const beaId = /modc\.join=([0-9a-f]+)/.exec(bea)[1]
			const issued = now
			now = issued + TICKET_MS + 1
			assert.equal((await fetch(`http://127.0.0.1:${first.ports.http}/join/${beaId}`)).status, 404, 'a day later the ticket is no longer accepted')
			assert.equal(enrolls, 1, 'an expired ticket does not create an account')
			const cam = await ask(first.images, 'aabbcc001155')
			const camId = /modc\.join=([0-9a-f]+)/.exec(cam)[1]
			let releaseHold
			hold = new Promise((resolve) => {
				releaseHold = resolve
			})
			const ac = new AbortController()
			const pending = fetch(`http://127.0.0.1:${first.ports.http}/join/${camId}`, {signal: ac.signal})
			for (let i = 0; enrolls < 2 && i < 100; i++) await new Promise((r) => setTimeout(r, 10))
			assert.equal(enrolls, 2, 'the cut-off fetch started the pairing')
			ac.abort()
			await pending.catch(() => {})
			releaseHold()
			hold = null
			await new Promise((r) => setTimeout(r, 50))
			now += ENROLL_FRESH_MS + 1
			const stale = await fetch(`http://127.0.0.1:${first.ports.http}/join/${camId}`)
			assert.equal(stale.status, 200, 'the ticket is still open after the pairing window')
			assert.equal(enrolls, 3, 'a stored pairing older than its window is created again')
			await stale.text()
		} finally {
			await first.images.stopServing()
		}
		assert.equal(logs.some((l) => l.includes(HASH) || l.includes(COMMAND) || l.includes(INPUT)), false, 'ticket secrets are not logged')
		now = 2_000_000_000
		enrolls = 0
		const second = await shareImages(dataDir, opts)
		let id = ''
		try {
			const text = await ask(second.images, 'aabbcc001122')
			id = /modc\.join=([0-9a-f]+)/.exec(text)[1]
		} finally {
			await second.images.stopServing()
		}
		const third = await shareImages(dataDir, opts)
		try {
			const res = await fetch(`http://127.0.0.1:${third.ports.http}/join/${id}`)
			assert.equal(res.status, 200)
			assert.equal(enrolls, 1)
			assert.equal(await res.text(), joinScript({username: 'ada', hash: HASH, command: COMMAND, input: INPUT}))
			assert.equal((await fetch(`http://127.0.0.1:${third.ports.http}/join/${id}`)).status, 404, 'a delivered account is not issued again')
		} finally {
			await third.images.stopServing()
		}
		const fourth = await shareImages(dataDir, opts)
		try {
			assert.equal((await fetch(`http://127.0.0.1:${fourth.ports.http}/join/${id}`)).status, 404, 'a restart keeps the account marked delivered')
			assert.equal(enrolls, 1)
		} finally {
			await fourth.images.stopServing()
		}
	})
})

test('a cut-off join can be retried, and a second fetch does not create another account', {skip: !qemuShare}, async () => {
	await withDir(async (dataDir) => {
		let enrolls = 0
		let release
		let mark
		const arm = () => {
			const hold = new Promise((resolve) => {
				release = resolve
			})
			const started = new Promise((resolve) => {
				mark = resolve
			})
			return {hold, started}
		}
		let hold = Promise.resolve()
		const enroll = async () => {
			enrolls += 1
			mark?.()
			await hold
			return {command: COMMAND, input: INPUT}
		}
		const who = (mac) => (mac === 'aa:bb:cc:00:11:22' || mac === 'aa:bb:cc:00:11:44' ? {name: 'Ada', account: {username: 'ada', hash: HASH}} : null)
		const {images, ports} = await shareImages(dataDir, {enroll, log: () => {}})
		const url = () => `http://127.0.0.1:${ports.http}/join/`
		try {
			const text = await images.script('modc/run/0123456789/aabbcc001122.ipxe', {serverIp: '127.0.0.1', who, clientIp: '127.0.0.1', knownIp: '127.0.0.1'})
			const id = /modc\.join=([0-9a-f]+)/.exec(text)[1]
			;({hold} = {hold: (await Promise.resolve(arm())).hold})
			const gate = arm()
			hold = gate.hold
			const first = fetch(`${url()}${id}`)
			const second = fetch(`${url()}${id}`)
			await gate.started
			await new Promise((r) => setTimeout(r, 30))
			assert.equal(enrolls, 1, 'the overlapping fetch does not create a second account')
			gate.release?.()
			release()
			const [a, b] = await Promise.all([first, second])
			assert.equal(a.status, 200)
			assert.equal(b.status, 200)
			assert.equal(await a.text(), await b.text())
			assert.equal((await fetch(`${url()}${id}`)).status, 404)
		} finally {
			release?.()
			await images.stopServing()
		}
		enrolls = 0
		const next = await shareImages(dataDir, {enroll, log: () => {}})
		const nextUrl = `http://127.0.0.1:${next.ports.http}/join/`
		try {
			const text = await next.images.script('modc/run/0123456789/aabbcc001144.ipxe', {serverIp: '127.0.0.1', who, clientIp: '127.0.0.1', knownIp: '127.0.0.1'})
			const id = /modc\.join=([0-9a-f]+)/.exec(text)[1]
			const gate = arm()
			hold = gate.hold
			const ac = new AbortController()
			const pending = fetch(`${nextUrl}${id}`, {signal: ac.signal})
			await gate.started
			ac.abort()
			await pending.catch(() => {})
			await new Promise((r) => setTimeout(r, 30))
			release()
			let saved = false
			const file = join(dataDir, 'netboot', 'tickets.json')
			for (let i = 0; i < 50; i++) {
				const raw = await readFile(file, 'utf8').catch(() => '')
				if (raw.includes(`"${id}"`) && raw.includes('"built":true')) {
					saved = true
					break
				}
				await new Promise((r) => setTimeout(r, 20))
			}
			assert.equal(saved, true, 'the account is stored before the reply is finished')
			assert.equal(enrolls, 1)
		} finally {
			release?.()
			await next.images.stopServing()
		}
		const idFile = join(dataDir, 'netboot', 'tickets.json')
		const savedId = /"id":"([0-9a-f]+)"/.exec(await readFile(idFile, 'utf8'))[1]
		const restarted = await shareImages(dataDir, {enroll, log: () => {}})
		try {
			const res = await fetch(`http://127.0.0.1:${restarted.ports.http}/join/${savedId}`)
			assert.equal(res.status, 200, 'a restart still redeems the account that was already given')
			assert.equal(enrolls, 1, 'the restarted redeem does not create another account')
			assert.equal(await res.text(), joinScript({username: 'ada', hash: HASH, command: COMMAND, input: INPUT}))
		} finally {
			await restarted.images.stopServing()
		}
	})
})
