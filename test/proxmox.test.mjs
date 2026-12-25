// Move from Proxmox (omarchyd/proxmox.mjs): reading Proxmox's configs, and moving a VM and a
// container over SSH, with a stand-in Proxmox.
import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import {chmod, mkdir, mkdtemp, open, readFile, rm, stat, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {PassThrough} from 'node:stream'
import {test} from 'node:test'
import zlib from 'node:zlib'

import {createProxmox, ctPlan, options, parseConfig, sizeBytes, slug, sparseWriter, vmPlan} from '../omarchyd/proxmox.mjs'

const QM = `agent: 1
bios: ovmf
boot: order=scsi0;ide2;net0
cores: 2
cpu: x86-64-v2-AES
efidisk0: local-lvm:vm-100-disk-0,efitype=4m,pre-enrolled-keys=1,size=4M
hostpci0: 0000:01:00,pcie=1
ide2: local:iso/ubuntu-24.04.iso,media=cdrom,size=2G
machine: q35
memory: 8192
name: web-server
net0: virtio=BC:24:11:AA:BB:CC,bridge=vmbr0,firewall=1
numa: 0
ostype: l26
scsi0: local-lvm:vm-100-disk-1,iothread=1,size=32G
scsi1: tank:vm-100-disk-2,size=100G
scsihw: virtio-scsi-single
sockets: 2
tpmstate0: local-lvm:vm-100-disk-3,size=4M,version=v2.0
virtio2: /dev/disk/by-id/ata-WDC_123,backup=0

[before-upgrade]
cores: 1
memory: 1024
`
const PCT = `arch: amd64
cores: 2
features: nesting=1
hostname: pihole
memory: 1024
mp0: local-lvm:vm-101-disk-1,mp=/data,size=20G
net0: name=eth0,bridge=vmbr0,hwaddr=BC:24:11:00:00:01,ip=192.168.1.53/24,gw=192.168.1.1,type=veth
ostype: debian
rootfs: local-lvm:vm-101-disk-0,size=8G
swap: 512
unprivileged: 1
`

test('Proxmox configs are read: disks in boot order, firmware, cores × sockets, and what doesn’t come along', () => {
	assert.equal(parseConfig(QM).cores, '2', 'not the snapshot section’s')
	assert.deepEqual(options('virtio=BC:24:11:AA:BB:CC,bridge=vmbr0'), {first: 'virtio=BC:24:11:AA:BB:CC', o: {bridge: 'vmbr0'}})
	assert.equal(sizeBytes('32G'), 32 * 1024 ** 3)
	assert.equal(sizeBytes('4M'), 4 * 1024 ** 2)
	assert.equal(sizeBytes('1.5T'), 1.5 * 1024 ** 4)
	assert.equal(sizeBytes('junk'), 0)
	assert.equal(slug('Web Server #2'), 'web-server-2')
	assert.equal(slug('123'), 'guest-123')
	const v = vmPlan(100, parseConfig(QM), 'running', 64)
	assert.equal(v.name, 'web-server')
	assert.equal(v.cores, 4)
	assert.equal(v.memoryMb, 8192)
	assert.equal(v.firmware, 'efi')
	assert.equal(v.machineType, 'q35')
	assert.equal(v.nic, 'virtio')
	assert.deepEqual(v.disks.map((d) => [d.key, d.volid, d.bus, d.size]), [
		['scsi0', 'local-lvm:vm-100-disk-1', 'sata', 32 * 1024 ** 3],
		['scsi1', 'tank:vm-100-disk-2', 'sata', 100 * 1024 ** 3],
	])
	assert.deepEqual(v.efi, {volid: 'local-lvm:vm-100-disk-0', type: '4m'})
	const notes = v.notes.join(' ')
	for (const n of ['/dev/disk/by-id/ata-WDC_123', 'Hardware passed through', 'TPM', 'SATA disks here', 'BC:24:11:AA:BB:CC']) assert.ok(notes.includes(n), n)
	assert.deepEqual(v.problems, [])
	assert.match(vmPlan(100, parseConfig(QM), '', 2).notes.join(' '), /It has 4 CPU cores\. This server has 2/)
	const bios = vmPlan(102, parseConfig('memory: 2048\nsata0: local:102/vm-102-disk-0.qcow2,size=10G\nnet0: e1000=AA:BB:CC:DD:EE:FF,bridge=vmbr0'), 'stopped')
	assert.deepEqual([bios.name, bios.firmware, bios.machineType, bios.nic, bios.cores, bios.efi], ['VM 102', 'bios', 'pc', 'e1000e', 1, null])
	assert.match(vmPlan(103, {lock: 'backup', scsi0: 'local-lvm:vm-103-disk-0'}).problems[0], /locked on Proxmox \(backup\)/)
	assert.match(vmPlan(104, {}).problems[0], /no disks/)
	const c = ctPlan(101, parseConfig(PCT), 'running', 64)
	assert.deepEqual([c.name, c.cores, c.memoryMb, c.diskGiB], ['pihole', 2, 1024, 8])
	assert.match(c.notes.join(' '), /mount points.*fixed address 192\.168\.1\.53\/24.*nesting/)
	assert.match(ctPlan(105, {hostname: 'x'}).problems[0], /no root disk/)
})

test('a disk is written with its empty stretches left as holes', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'pmx-sparse-'))
	try {
		const file = join(dir, 'd.raw')
		const fh = await open(file, 'w')
		const w = sparseWriter(fh)
		const data = Buffer.alloc(8 * 1024 * 1024)
		data.fill(7, 0, 4096)
		data.fill(9, 6 * 1024 * 1024, 6 * 1024 * 1024 + 10)
		const src = new PassThrough()
		const done = new Promise((r, j) => w.on('finish', r).on('error', j))
		src.pipe(w)
		for (let i = 0; i < data.length; i += 300_000) src.write(data.subarray(i, i + 300_000))
		src.end()
		await done
		await fh.close()
		const st = await stat(file)
		assert.equal(st.size, data.length)
		assert.ok((await readFile(file)).equals(data))
		assert.ok(st.blocks * 512 < data.length / 2, `sparse: ${st.blocks * 512} bytes on disk`)
	} finally {
		await rm(dir, {recursive: true, force: true})
	}
})

// A stand-in Proxmox: what its commands answer, and what its disks hold.
function standIn({vmState = 'running', disk, efiVars, ctBackup, zstd = true, places = null, statusFails = false, rsync = null, nodeName = 'pve', placesRun = null, timeline = null}) {
	const calls = []
	const streams = []
	const state = {vm: vmState}
	const resources = [
		{vmid: 100, name: 'web-server', node: 'pve', status: vmState, type: 'qemu'},
		{vmid: 101, name: 'pihole', node: 'pve', status: 'running', type: 'lxc'},
		{vmid: 200, name: 'far-away', node: 'pve2', status: 'running', type: 'qemu'},
	]
	const conf = 'bios: ovmf\nboot: order=scsi0\ncores: 2\nefidisk0: local-lvm:vm-100-disk-0,efitype=4m,size=4M\nmachine: q35\nmemory: 4096\nname: web-server\nnet0: virtio=BC:24:11:AA:BB:CC,bridge=vmbr0\nscsi0: local-lvm:vm-100-disk-1,size=8M\n'
	const run = async (cmd, argv = [], opts = {}) => {
		const r = String(argv.at(-1) ?? '')
		calls.push([cmd, r])
		timeline?.push(r)
		if (cmd === 'ssh-keygen') return {stdout: '# pve SSH-2.0\npve ED25519 SHA256:abcDEF123=\n', stderr: ''}
		if (cmd === 'rsync' && rsync) return rsync(argv, opts)
		if (cmd !== 'ssh') return {stdout: '', stderr: ''}
		if (r.startsWith('pveversion')) return {stdout: `pve-manager/8.3.2/3e76eec21c4a14a7 (running kernel: 6.8.12-5-pve)\n\nnode=${nodeName}\nhas-qm\nhas-pct\nhas-pvesm\nhas-pvesh\nhas-vzdump\nhas-rsync\n${zstd ? 'has-zstd\n' : ''}`, stderr: ''}
		if (r.startsWith('pvesh get /cluster/resources')) return {stdout: JSON.stringify(resources), stderr: ''}
		if (r.startsWith('for id in 100')) return {stdout: `@@vm 100\n${conf}@@ct 101\n${PCT}`, stderr: ''}
		if (r.startsWith('for v in') && placesRun) return placesRun(r)
		if (r.startsWith('for v in')) return {stdout: places ?? `local-lvm:vm-100-disk-1|block|${disk.length}|/dev/pve/vm-100-disk-1\nlocal-lvm:vm-100-disk-0|block|4194304|/dev/pve/vm-100-disk-0\n`, stderr: ''}
		if (r === 'qm status 100') {
			if (statusFails) throw new Error('ssh: connect to host pve port 22: Connection timed out')
			return {stdout: `status: ${state.vm}\n`, stderr: ''}
		}
		if (r.startsWith('qm shutdown 100')) {
			state.vm = 'stopped'
			return {stdout: '', stderr: ''}
		}
		return {stdout: '', stderr: ''}
	}
	const spawnImpl = (cmd, argv) => {
		const r = String(argv.at(-1))
		streams.push(r)
		timeline?.push(r)
		const child = new EventEmitter()
		child.stdout = new PassThrough()
		child.stderr = new PassThrough()
		child.kill = () => {}
		let body = Buffer.alloc(0)
		if (r.startsWith('dd if=')) body = r.includes('zstd') ? zlib.zstdCompressSync(disk) : disk
		else if (r.startsWith('head -c 540672')) body = efiVars
		else if (r.startsWith('vzdump 101')) body = ctBackup
		setImmediate(() => {
			child.stdout.end(body)
			child.stderr.end()
			setImmediate(() => child.emit('close', 0, null))
		})
		return child
	}
	return {run, spawnImpl, calls, streams, state}
}

async function waitJob(p) {
	let st
	for (let i = 0; i < 400; i++) {
		st = await p.procedures['proxmox.status'].run()
		if (st.job?.endedAt) return st
		await new Promise((r) => setTimeout(r, 10))
	}
	return st
}

test('a VM comes over: shut down when asked, its disk streamed and sparse, its boot entries, its settings', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'pmx-vm-'))
	const disk = Buffer.alloc(8 * 1024 * 1024)
	disk.write('BOOT SECTOR', 0)
	disk.write('the end', disk.length - 7)
	const efiVars = Buffer.alloc(540672, 0xee)
	const fake = standIn({disk, efiVars, ctBackup: Buffer.alloc(0)})
	const imported = []
	const machines = {
		importedVm: () => false,
		importVm: async (spec) => {
			imported.push({...spec, data: await readFile(spec.disks[0].file), vars: spec.nvram ? await readFile(spec.nvram) : null})
			return {id: 'm1'}
		},
		importState: () => ({done: true, error: null, name: 'web-server'}),
	}
	const p = createProxmox({dataDir: dir, machines, containers: null, files: null, run: fake.run, spawnImpl: fake.spawnImpl, runtimeDir: dir, pollMs: 5})
	try {
		await assert.rejects(p.procedures['proxmox.connect'].run({host: 'evil host; rm', password: 'x'}), /name or address/)
		const c = await p.procedures['proxmox.connect'].run({host: 'https://pve.local:8006/', password: 's3cret'})
		assert.deepEqual([c.host, c.port, c.version, c.node, c.fingerprint], ['pve.local', 22, '8.3.2', 'pve', 'SHA256:abcDEF123='])
		const scan = await p.procedures['proxmox.scan'].run()
		assert.deepEqual(scan.vms.map((v) => [v.vmid, v.name, v.state, v.size]), [['100', 'web-server', 'running', disk.length]])
		assert.deepEqual(scan.cts.map((x) => [x.vmid, x.name]), [['101', 'pihole']])
		assert.deepEqual(scan.elsewhere, [{vmid: '200', name: 'far-away', node: 'pve2', type: 'vm'}], 'guests on other nodes are named, not offered')
		// Running and not to be shut down: it says so.
		await p.procedures['proxmox.start'].run({vms: ['100']})
		let st = await waitJob(p)
		assert.equal(st.job.items[0].status, 'failed')
		assert.match(st.job.items[0].error, /Shut down web-server on Proxmox first \(it’s running\)/)
		assert.equal(imported.length, 0)
		await p.procedures['proxmox.done'].run()
		// Shut down when asked, then copied.
		await p.procedures['proxmox.start'].run({vms: ['100'], shutdownRunning: true})
		st = await waitJob(p)
		assert.equal(st.job.items[0].status, 'done', st.job.items[0].error)
		assert.ok(fake.calls.some(([, r]) => r === 'qm shutdown 100 --timeout 180'))
		assert.equal(imported.length, 1)
		const spec = imported[0]
		assert.deepEqual([spec.name, spec.cores, spec.memoryMb, spec.firmware, spec.machineType, spec.nic], ['web-server', 2, 4096, 'efi', 'q35', 'virtio'])
		assert.deepEqual(spec.disks.map((d) => [d.bus, d.format]), [['sata', 'raw']])
		assert.ok(spec.data.equals(disk), 'the disk came over whole')
		assert.ok(spec.vars.equals(efiVars), 'its boot entries came along')
		assert.ok(fake.streams.includes("dd if='/dev/pve/vm-100-disk-1' bs=4M status=none | zstd -1 -T0 -q -c"))
		assert.ok(fake.streams.includes("head -c 540672 '/dev/pve/vm-100-disk-0'"))
		assert.match(st.job.items[0].note, /shut down on Proxmox\. Start it there again/)
		assert.match(st.job.items[0].note, /BC:24:11:AA:BB:CC/)
		// Nothing is left behind in the staging folder.
		assert.deepEqual(await readFile(join(dir, 'proxmox', 'staging')).catch((e) => e.code), 'EISDIR')
		const {readdir} = await import('node:fs/promises')
		assert.deepEqual(await readdir(join(dir, 'proxmox', 'staging')), [])
	} finally {
		p.close()
		await rm(dir, {recursive: true, force: true})
	}
})

test('a disk on storage this can’t read, or in another format, is named before anything starts', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'pmx-ceph-'))
	const fake = standIn({vmState: 'stopped', disk: Buffer.alloc(16), efiVars: Buffer.alloc(0), ctBackup: Buffer.alloc(0), places: 'local-lvm:vm-100-disk-1|other|0|rbd:ceph/vm-100-disk-1:mon_host=10.0.0.1\nlocal-lvm:vm-100-disk-0|other|0|rbd:ceph/x\n'})
	const p = createProxmox({dataDir: dir, machines: {importVm: async () => ({})}, containers: null, files: null, run: fake.run, spawnImpl: fake.spawnImpl, runtimeDir: dir, pollMs: 5})
	try {
		await p.procedures['proxmox.connect'].run({host: 'pve', password: 's'})
		const scan = await p.procedures['proxmox.scan'].run()
		assert.match(scan.vms[0].problems[0], /storage this can’t read directly \(rbd:ceph/)
		assert.match(scan.vms[0].notes.join(' '), /boot entries .* aren’t brought over/)
		await assert.rejects(p.procedures['proxmox.start'].run({vms: ['100']}), /web-server: Its disk scsi0 is on storage/)
		await assert.rejects(p.procedures['proxmox.start'].run({vms: []}), /Choose at least one/)
	} finally {
		p.close()
		await rm(dir, {recursive: true, force: true})
	}
})

test('a container comes over: backed up live with vzdump into Home/Proxmox, made a template, then a container like it', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'pmx-ct-'))
	const ctBackup = Buffer.alloc(64 * 1024, 3)
	const fake = standIn({disk: Buffer.alloc(16), efiVars: Buffer.alloc(0), ctBackup})
	const made = []
	let imported = null
	const containers = {
		templateImport: () => null,
		procedures: {
			'containers.list': {run: async () => [{name: 'pihole'}]},
			'containers.templates': {run: async () => (imported ? [{name: imported.template, alias: `modc/${imported.template}`}] : [])},
			'containers.importTemplate': {
				run: async (input) => {
					imported = {...input, bytes: (await readFile(join(dir, 'tree', input.path))).length}
					return {template: input.template}
				},
			},
			'containers.create': {run: async (input) => (made.push(input), {name: input.name})},
		},
	}
	const files = {resolve: async (v) => ({real: join(dir, 'tree', String(v))})}
	await mkdir(join(dir, 'tree'), {recursive: true})
	const p = createProxmox({dataDir: dir, machines: null, containers, files, run: fake.run, spawnImpl: fake.spawnImpl, runtimeDir: dir, pollMs: 5})
	try {
		await p.procedures['proxmox.connect'].run({host: 'pve', password: 's'})
		await p.procedures['proxmox.scan'].run()
		await p.procedures['proxmox.start'].run({cts: ['101']})
		const st = await waitJob(p)
		assert.equal(st.job.items[0].status, 'done', st.job.items[0].error)
		assert.ok(fake.streams.includes('vzdump 101 --stdout --mode snapshot 2>/dev/null | zstd -1 -T0 -q -c'), 'live, without stopping it')
		assert.deepEqual(imported, {path: '/Home/Proxmox/pihole-101.tar.zst', template: 'proxmox-pihole-101', bytes: ctBackup.length})
		assert.deepEqual(made, [{name: 'pihole-101', image: 'template:modc/proxmox-pihole-101', cpus: 2, memoryMiB: 1024, diskGiB: 8}])
		assert.match(st.job.items[0].note, /Saved here as pihole-101 because that name was taken/)
		assert.match(st.job.items[0].note, /kept in Home\/Proxmox\/pihole-101\.tar\.zst/)
		assert.match(st.job.items[0].note, /fixed address 192\.168\.1\.53\/24/)
	} finally {
		p.close()
		await rm(dir, {recursive: true, force: true})
	}
})

test('a VM whose status Proxmox doesn’t give is not copied', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'pmx-status-'))
	const fake = standIn({vmState: 'stopped', disk: Buffer.alloc(1024), efiVars: Buffer.alloc(540672), ctBackup: Buffer.alloc(0), statusFails: true})
	const machines = {importedVm: () => false, importVm: async () => assert.fail('nothing is imported'), importState: () => ({done: true})}
	const p = createProxmox({dataDir: dir, machines, containers: null, files: null, run: fake.run, spawnImpl: fake.spawnImpl, runtimeDir: dir, pollMs: 5})
	try {
		await p.procedures['proxmox.connect'].run({host: 'pve', password: 's'})
		await p.procedures['proxmox.scan'].run()
		await p.procedures['proxmox.start'].run({vms: ['100'], shutdownRunning: true})
		const st = await waitJob(p)
		assert.equal(st.job.items[0].status, 'failed')
		assert.match(st.job.items[0].error, /Couldn’t ask Proxmox whether web-server is running/)
		assert.equal(fake.streams.some((r) => r.startsWith('dd if=')), false, 'no disk was read')
	} finally {
		p.close()
		await rm(dir, {recursive: true, force: true})
	}
})

test('Stop ends a disk copy that goes over rsync', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'pmx-rsync-'))
	let started = null
	let killed = false
	const rsync = (argv, opts) =>
		new Promise((resolve, reject) => {
			const child = {kill: () => ((killed = true), reject(new Error('rsync: killed by SIGTERM')))}
			opts.onChild?.(child)
			started?.()
		})
	const running = new Promise((r) => (started = r))
	const fake = standIn({
		vmState: 'stopped',
		disk: Buffer.alloc(1024),
		efiVars: Buffer.alloc(0),
		ctBackup: Buffer.alloc(0),
		places: 'local-lvm:vm-100-disk-1|file|1048576|/var/lib/vz/images/100/vm-100-disk-1.qcow2|qcow2\nlocal-lvm:vm-100-disk-0|block|4194304|/dev/pve/vm-100-disk-0\n',
		rsync,
	})
	const p = createProxmox({dataDir: dir, machines: {importedVm: () => false, importVm: async () => assert.fail('nothing is imported'), importState: () => ({done: true})}, containers: null, files: null, run: fake.run, spawnImpl: fake.spawnImpl, runtimeDir: dir, pollMs: 5})
	try {
		await p.procedures['proxmox.connect'].run({host: 'pve', password: 's'})
		const scan = await p.procedures['proxmox.scan'].run()
		assert.deepEqual(scan.vms[0].problems, [])
		await p.procedures['proxmox.start'].run({vms: ['100']})
		await running
		await p.procedures['proxmox.cancel'].run()
		const st = await waitJob(p)
		assert.equal(killed, true, 'the rsync copy was stopped')
		assert.ok(st.job.endedAt)
		assert.equal(st.job.items[0].status, 'skipped')
	} finally {
		p.close()
		await rm(dir, {recursive: true, force: true})
	}
})

test('only the owner can move from Proxmox, and the web server passes the calls on', async () => {
	const server = await readFile(new URL('../omarchyd/server.mjs', import.meta.url), 'utf8')
	assert.match(server, /Object\.entries\(proxmox\.procedures\)\.map\(\(\[name, p\]\) => \[name, \{kind: p\.kind, run: \(input, \{auth\}\) => \(ownerOnly\(auth, 'move from Proxmox'\), p\.run\(input\)\)\}\]\)/)
	const app = await readFile(new URL('../server/app.mjs', import.meta.url), 'utf8')
	for (const p of ['status', 'connect', 'scan', 'start', 'cancel', 'done', 'disconnect', 'forgetHost']) assert.match(app, new RegExp(`'proxmox\\.${p}': '(query|mutation)'`))
})

test('Settings opens Move from Proxmox next to Move from Unraid, for the owner', async () => {
	const server = await readFile(new URL('../web/src/screens/ServerSettings.tsx', import.meta.url), 'utf8')
	const unraid = server.indexOf('label="Move from Unraid"')
	const pmx = server.indexOf('label="Move from Proxmox"')
	assert.ok(unraid > 0 && pmx > unraid)
	assert.match(server, /label="Move from Proxmox" sub="Virtual machines and containers" onClick=\{\(\) => openPage\('proxmox'\)\}/)
	const settings = await readFile(new URL('../web/src/screens/Settings.tsx', import.meta.url), 'utf8')
	assert.match(settings, /if \(page === 'proxmox' && owner\) return <ProxmoxPage onBack=\{nestedBack\} \/>/)
	const page = await readFile(new URL('../web/src/proxmox.tsx', import.meta.url), 'utf8')
	// A running VM is shut down only when asked, and only after saying so.
	assert.match(page, /if \(runningVms\.length && !shutdownRunning\) \{/)
	assert.match(page, /`Shut down \$\{plural\(runningVms\.length, 'VM'\)\} on Proxmox\?`/)
	// A running container that will be stopped for its backup is named in the confirm too.
	assert.match(page, /if \(shutdownRunning && \(runningVms\.length \|\| runningCts\.length\)\) \{/)
	assert.match(page, /stopped on Proxmox while .* backed up, then started again/)
	// The browser waits as long as the server for connecting and looking.
	const api = await readFile(new URL('../web/src/api.ts', import.meta.url), 'utf8')
	const slow = api.slice(api.indexOf('const SLOW_RPC'), api.indexOf('])', api.indexOf('const SLOW_RPC')))
	for (const call of ['proxmox.connect', 'proxmox.scan']) assert.ok(slow.includes(`'${call}'`), `${call} is a slow call in the browser`)
	assert.match(page, /mutate\('proxmox\.start', input\)/)
	assert.doesNotMatch(page, /localStorage|safeSession/, 'nothing about the connection is kept in the browser')
})

// Run the scan's own disk script with stand-ins for Proxmox's tools, so the shell itself is what's tested.
// It runs under dash when there is one: a plain POSIX shell, in case root's shell on Proxmox isn't bash.
const SH = (await import('node:fs')).existsSync('/usr/bin/dash') ? '/usr/bin/dash' : 'bash'
async function runPlacesScript(script, {lvSize}) {
	const bin = await mkdtemp(join(tmpdir(), 'pmx-bin-'))
	const put = async (name, body) => {
		await writeFile(join(bin, name), `#!/bin/bash\n${body}\n`)
		await chmod(join(bin, name), 0o755)
	}
	// local-lvm volumes resolve to /dev/pve/...; none of those exist here, like a stopped VM's thin volumes.
	await put('pvesm', 'echo "/dev/pve/${2#*:}"')
	await put('lvs', lvSize ? `echo "  ${lvSize} "` : 'exit 5')
	const {spawnSync} = await import('node:child_process')
	const r = spawnSync(SH, ['-c', script], {encoding: 'utf8', env: {PATH: `${bin}:/usr/bin:/bin`}})
	await rm(bin, {recursive: true, force: true})
	return {stdout: r.stdout, stderr: r.stderr}
}

test('a stopped VM on local-lvm (LVM-thin, not active) can be chosen, and its disks are switched on only to copy them', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'pmx-lvoff-'))
	const disk = Buffer.alloc(8 * 1024 * 1024)
	disk.write('BOOT SECTOR', 0)
	const efiVars = Buffer.alloc(540672, 0xee)
	const timeline = []
	const fake = standIn({vmState: 'stopped', disk, efiVars, ctBackup: Buffer.alloc(0), timeline, placesRun: (script) => runPlacesScript(script, {lvSize: disk.length})})
	// Proxmox: the system disk is off and gets switched on; the EFI disk is already on and is left as it is.
	const plainRun = fake.run
	const offAfter = []
	fake.run = async (cmd, argv = [], opts) => {
		const r = String(argv.at(-1) ?? '')
		if (cmd === 'ssh' && r.startsWith('if [ -b ')) {
			timeline.push(r)
			return {stdout: r.includes('vm-100-disk-1') ? 'switched\n' : 'on\n', stderr: ''}
		}
		if (cmd === 'ssh' && r.startsWith('lvchange -an')) offAfter.push(r)
		return plainRun(cmd, argv, opts)
	}
	const imported = []
	const machines = {
		importedVm: () => false,
		importVm: async (spec) => (imported.push(spec), {id: 'm1'}),
		importState: () => ({done: true, error: null, name: 'web-server'}),
	}
	const p = createProxmox({dataDir: dir, machines, containers: null, files: null, run: fake.run, spawnImpl: fake.spawnImpl, runtimeDir: dir, pollMs: 5})
	try {
		await p.procedures['proxmox.connect'].run({host: 'pve.local', password: 's3cret'})
		const scan = await p.procedures['proxmox.scan'].run()
		const vm = scan.vms[0]
		assert.deepEqual(vm.problems, [], 'nothing stops it being chosen')
		assert.equal(vm.size, disk.length, 'its size comes from lvs')
		assert.ok(!vm.notes.some((n) => /EFI disk/.test(n)), 'its boot entries still come along')
		await p.procedures['proxmox.start'].run({vms: ['100']})
		const st = await waitJob(p)
		assert.equal(st.job.items[0].status, 'done', st.job.items[0].error)
		assert.equal(imported.length, 1)
		const on = timeline.indexOf("if [ -b '/dev/pve/vm-100-disk-1' ]; then echo on; else lvchange -aey -K '/dev/pve/vm-100-disk-1' && echo switched; fi")
		const read = timeline.findIndex((x) => x.startsWith("dd if='/dev/pve/vm-100-disk-1'"))
		const off = timeline.indexOf("lvchange -an '/dev/pve/vm-100-disk-1'")
		assert.ok(on >= 0 && on < read && read < off, `checked and switched on (-K for templates), read, switched off: ${JSON.stringify(timeline.filter((x) => /lvchange|dd if|head -c/.test(x)))}`)
		assert.ok(timeline.some((x) => x.startsWith("if [ -b '/dev/pve/vm-100-disk-0' ]")), 'the EFI disk is checked too')
		assert.deepEqual(offAfter, ["lvchange -an '/dev/pve/vm-100-disk-1'"], 'a disk that was already on is left on')
	} finally {
		p.close()
		await rm(dir, {recursive: true, force: true})
	}
})

test('a disk that is neither a device, a file nor an LVM volume is still named as unreadable', async () => {
	const out = await runPlacesScript("for v in 'ceph:vm-100-disk-1'; do p=$(pvesm path \"$v\" 2>/dev/null); if [ -b \"$p\" ]; then echo b; elif [ -f \"$p\" ]; then echo f; elif [ \"${p#/dev/}\" != \"$p\" ] && s=$(lvs --noheadings --nosuffix --units b -o lv_size \"$p\" 2>/dev/null) && [ -n \"${s// /}\" ]; then echo \"$v|lvoff|${s// /}|$p\"; else echo \"$v|other|0|$p\"; fi; done", {lvSize: null})
	assert.match(out.stdout, /\|other\|0\|/)
})

test('a Proxmox host whose name is a full one (pve.lan) still finds its own guests', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'pmx-fqdn-'))
	const fake = standIn({disk: Buffer.alloc(1024), efiVars: Buffer.alloc(0), ctBackup: Buffer.alloc(0), nodeName: 'pve.lan'})
	const p = createProxmox({dataDir: dir, machines: {importedVm: () => false}, containers: null, files: null, run: fake.run, spawnImpl: fake.spawnImpl, runtimeDir: dir, pollMs: 5})
	try {
		const c = await p.procedures['proxmox.connect'].run({host: 'pve.lan', password: 's3cret'})
		assert.equal(c.node, 'pve')
		const scan = await p.procedures['proxmox.scan'].run()
		assert.deepEqual(scan.vms.map((v) => v.vmid), ['100'], 'its VMs are offered, not listed as on another node')
		assert.deepEqual(scan.elsewhere.map((x) => x.node), ['pve2'])
	} finally {
		p.close()
		await rm(dir, {recursive: true, force: true})
	}
})

test('a disk that can’t be switched off again says so in its note', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'pmx-lvleft-'))
	const disk = Buffer.alloc(1024 * 1024)
	const fake = standIn({vmState: 'stopped', disk, efiVars: Buffer.alloc(540672), ctBackup: Buffer.alloc(0)})
	const plainRun = fake.run
	fake.run = async (cmd, argv = [], opts) => {
		const r = String(argv.at(-1) ?? '')
		if (cmd === 'ssh' && r.startsWith('if [ -b ')) return {stdout: 'switched\n', stderr: ''}
		if (cmd === 'ssh' && r.startsWith('lvchange -an')) throw new Error('Logical volume in use')
		return plainRun(cmd, argv, opts)
	}
	const machines = {importedVm: () => false, importVm: async () => ({id: 'm1'}), importState: () => ({done: true, error: null, name: 'web-server'})}
	const p = createProxmox({dataDir: dir, machines, containers: null, files: null, run: fake.run, spawnImpl: fake.spawnImpl, runtimeDir: dir, pollMs: 5})
	try {
		await p.procedures['proxmox.connect'].run({host: 'pve.local', password: 's3cret'})
		await p.procedures['proxmox.scan'].run()
		await p.procedures['proxmox.start'].run({vms: ['100']})
		const st = await waitJob(p)
		assert.equal(st.job.items[0].status, 'done', st.job.items[0].error)
		assert.match(st.job.items[0].note, /was left switched on \(lvchange -an didn’t work\)/)
	} finally {
		p.close()
		await rm(dir, {recursive: true, force: true})
	}
})

// Proxmox 9's QEMU lists the file layer first under "children" (format "file", size of the file on disk).
const QEMU9_INFO = JSON.stringify({children: [{name: 'file', info: {children: [], 'virtual-size': 197120, filename: '/var/lib/vz/images/100/vm-100-disk-0.qcow2', format: 'file', 'actual-size': 200704, 'format-specific': {type: 'file', data: {}}, 'dirty-flag': false}}], 'virtual-size': 34359738368, filename: '/var/lib/vz/images/100/vm-100-disk-0.qcow2', 'cluster-size': 65536, format: 'qcow2', 'actual-size': 200704, 'dirty-flag': false}, null, 4)

test('a qcow2 disk file on Proxmox 9 is read as qcow2 with its real size, not as a "file file"', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'pmx-qcow-'))
	const img = join(dir, 'vm-100-disk-0.qcow2')
	await writeFile(img, Buffer.alloc(4096))
	const bin = join(dir, 'bin')
	await mkdir(bin)
	const put = async (name, body) => {
		await writeFile(join(bin, name), `#!/bin/bash\n${body}\n`)
		await chmod(join(bin, name), 0o755)
	}
	await put('pvesm', `echo ${JSON.stringify(img)}`)
	await writeFile(join(dir, 'info.json'), QEMU9_INFO)
	await put('qemu-img', `cat ${JSON.stringify(join(dir, 'info.json'))}`)
	const timeline = []
	let placesOut = null
	const fake = standIn({vmState: 'stopped', disk: Buffer.alloc(1024), efiVars: Buffer.alloc(0), ctBackup: Buffer.alloc(0), timeline, placesRun: async (script) => {
		const {spawnSync} = await import('node:child_process')
		const r = spawnSync(SH, ['-c', script], {encoding: 'utf8', env: {PATH: `${bin}:/usr/bin:/bin`}})
		placesOut = r.stdout
		return {stdout: r.stdout, stderr: r.stderr}
	}})
	const p = createProxmox({dataDir: dir, machines: {importedVm: () => false}, containers: null, files: null, run: fake.run, spawnImpl: fake.spawnImpl, runtimeDir: dir, pollMs: 5})
	try {
		await p.procedures['proxmox.connect'].run({host: 'pve.local', password: 's3cret'})
		const scan = await p.procedures['proxmox.scan'].run()
		const vm = scan.vms[0]
		assert.match(placesOut, /\|file\|34359738368\|.*\|qcow2$/m, placesOut)
		assert.ok(!vm.problems.some((x) => /file file/.test(x)), JSON.stringify(vm.problems))
		assert.equal(vm.size, 34359738368)
	} finally {
		p.close()
		await rm(dir, {recursive: true, force: true})
	}
})
