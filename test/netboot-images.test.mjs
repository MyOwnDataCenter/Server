// Your own images for network boot (omarchyd/netboot-images.mjs, netboot-guest.mjs): publishing a
// machine, versions, the start scripts, and sharing. The sharing test runs only where QEMU's
// qemu-storage-daemon and qemu-img are installed.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {copyFile, mkdtemp, readFile, rm, stat, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import net from 'node:net'

import {createNetbootImages, hostName, imageScript, menuLabel, messageScript, parseSums, safeArgs} from '../omarchyd/netboot-images.mjs'
import {bootScript} from '../omarchyd/netboot.mjs'
import {createHash} from 'node:crypto'
import {mkdir} from 'node:fs/promises'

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
		`kernel http://192.168.25.80:8069/loader/vmlinuz initrd=loader.img console=tty0 quiet modc.mode=run modc.nbd=192.168.25.80:10809:run-aa modc.name=desk-one modc.id=f00d modc.label=Lab_x_desktop modc.fw=efi modc.args=${Buffer.from('quiet nvidia-drm.modeset=1').toString('hex')} BOOTIF=01-\${netX/mac:hexhyp} || goto failed`,
	)
	assert.match(run, /^initrd http:\/\/192\.168\.25\.80:8069\/loader\/loader\.img \|\| goto failed$/m)
	// Not sent and not started are told apart: a refused start on UEFI is Secure Boot, not network boot being off.
	assert.match(run, /^boot \|\| goto refused$/m)
	assert.match(run, /:failed\necho This server did not send the loader\. Check that network boot is on\.\ngoto back\n/)
	assert.match(run, /:refused\necho This computer would not start the loader\. Secure Boot is probably on\.\n[\s\S]*?Turn Secure Boot off[^\n]*\n:back\n/)
	const bios = imageScript({...common, mode: 'install', exportName: 'img-bb', firmware: 'bios', args: []})
	assert.match(bios, /:refused\necho This computer would not start the loader\.\n:back\n/)
	assert.doesNotMatch(bios, /Secure Boot/)
	for (const line of run.split('\n').filter((l) => l.startsWith('echo '))) assert.doesNotMatch(line, /['"$\\]/, 'nothing iPXE would read as quoting or a setting')
	assert.match(imageScript({...common, mode: 'install', exportName: 'img-bb', firmware: 'bios', args: []}), /modc\.mode=install modc\.nbd=192\.168\.25\.80:10809:img-bb .*modc\.fw=bios BOOTIF/)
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
		const images = createNetbootImages({dataDir, machineSource: async () => m.src, ports, run, loader, log: () => {}, waitMs: {shutdown: 1000, poll: 1}})
		try {
			await images.publish({machineId: 'vm1', name: 'Lab desktop'})
			const {images: list} = await waitJob(images)
			const id = list[0].id
			await images.startServing()
			const allowed = (mac) => (mac === 'aa:bb:cc:00:11:22' ? {name: 'Desk One'} : null)
			assert.equal(await images.script(`modc/run/${id}/112233445566.ipxe`, {serverIp: '127.0.0.1', who: allowed}), null, 'not an allowed computer')
			const runText = await images.script(`modc/run/${id}/aabbcc001122.ipxe`, {serverIp: '127.0.0.1', who: allowed})
			const exportName = /modc\.nbd=127\.0\.0\.1:\d+:(run-[0-9a-f]{32})/.exec(runText)[1]
			assert.match(runText, /modc\.name=desk-one/)
			const again = await images.script(`modc/run/${id}/aabbcc001122.ipxe`, {serverIp: '127.0.0.1', who: allowed})
			assert.ok(again.includes(exportName), 'the same disk next time')
			const info = JSON.parse(execFileSync('qemu-img', ['info', '--output=json', `nbd://127.0.0.1:${ports.nbd}/${exportName}`]).toString())
			assert.equal(info['virtual-size'], 64 * 1024 * 1024)
			// The image itself is shared read-only for installs.
			const inst = await images.script(`modc/install/${id}/aabbcc001122.ipxe`, {serverIp: '127.0.0.1', who: allowed})
			const base = /modc\.nbd=127\.0\.0\.1:\d+:(img-[0-9a-f]{32})/.exec(inst)[1]
			if (has('qemu-io')) {
				let refused = ''
				try {
					execFileSync('qemu-io', ['-f', 'raw', '-c', 'write 0 512', `nbd://127.0.0.1:${ports.nbd}/${base}`], {stdio: 'pipe'})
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
			const ask = () => images.script('modc/run/0123456789/aabbccddeeff.ipxe', {serverIp: '127.0.0.1', who})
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
