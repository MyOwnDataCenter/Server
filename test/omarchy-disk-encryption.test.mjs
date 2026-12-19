// Omarchy 4.6 refuses an unencrypted autoinstall before it changes the disk. The passphrase is
// typed at install time and written only into the cidata seed, never the catalog or the machine.
// That seed stays until the first stop or restart, the same path that drops a Windows answer ISO, then it is deleted.
// Hibernate keeps it, because the saved domain still names the file. A delete that fails is retried next time.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {omarchyConfiguration, omarchyCredentials} from '../omarchyd/machine-media.mjs'
import {createMachines} from '../omarchyd/machines.mjs'
import {RpcError} from '../omarchyd/rpc.mjs'

const ACCOUNT = 'account-pass-hunter2'
const DISK = 'luks-passphrase-typed'
const LEAK = 'client-sent-passphrase'
const BOGUS = 'catalog-flag-is-not-a-passphrase'

test('the catalog file has no password, and only Omarchy 4.6 requires encryption', async () => {
	const text = await readFile(new URL('../omarchyd/machine-catalog.json', import.meta.url), 'utf8')
	assert.equal(/password/i.test(text), false)
	const catalog = JSON.parse(text)
	// Released servers read only images. 4.6.1 stays in encryptedImages so they never list it.
	const marked = [...catalog.images, ...(catalog.encryptedImages ?? [])].filter((image) => image.requiresDiskEncryption === true).map((image) => image.id)
	assert.deepEqual(marked, ['omarchy-4.6.1-amd64'])
	assert.equal(catalog.images.some((image) => image.id === 'omarchy-4.6.1-amd64'), false)
	assert.deepEqual(catalog.encryptedImages.map((image) => image.id), ['omarchy-4.6.1-amd64'])
	assert.equal(catalog.images.find((image) => image.id === 'omarchy-4.5.0-amd64').requiresDiskEncryption, undefined)
	const walk = (value, path) => {
		if (!value || typeof value !== 'object') return
		for (const [key, child] of Object.entries(value)) {
			assert.equal(/password/i.test(key), false, path + key)
			walk(child, `${path}${key}.`)
		}
	}
	walk(catalog, '')
})

test('the seed names LUKS on the root partition only when a passphrase was supplied', () => {
	const plain = omarchyConfiguration({host: 'om', diskSizeGb: 40})
	assert.equal(plain.disk_config.disk_encryption, undefined)
	assert.equal(omarchyCredentials({username: 'chris', hash: '$6$x'}).encryption_password, undefined)

	const cfg = omarchyConfiguration({host: 'om', diskSizeGb: 40, encryptionPassword: DISK})
	const parts = cfg.disk_config.device_modifications[0].partitions
	const boot = parts.find((part) => part.mountpoint === '/boot')
	const root = parts.find((part) => part.fs_type === 'btrfs')
	const enc = cfg.disk_config.disk_encryption
	assert.equal(enc.encryption_type, 'luks')
	assert.deepEqual(enc.lvm_volumes, [])
	assert.equal(enc.iter_time, 2000)
	assert.deepEqual(enc.partitions, [root.obj_id])
	assert.equal(enc.partitions.includes(boot.obj_id), false)
	assert.equal(enc.encryption_password, DISK)
	const creds = omarchyCredentials({username: 'chris', hash: '$6$x', encryptionPassword: DISK})
	assert.equal(creds.encryption_password, DISK)
	assert.equal(creds.users[0].enc_password, '$6$x')
	assert.equal(JSON.stringify(creds).includes(ACCOUNT), false)
})

test('a 4.6 install carries the typed passphrase, a missing one changes no disk, and 4.5 stays unencrypted', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'omarchy-luks-'))
	try {
		const dataDir = join(root, 'data')
		const arch = os.arch() === 'arm64' ? 'arm64' : 'amd64'
		const iso = Buffer.from('omarchy-iso-bytes')
		const sha = createHash('sha256').update(iso).digest('hex')
		const image = (id, extra = {}) => ({
			id,
			familyId: 'omarchy',
			name: 'Omarchy',
			version: '1',
			arch,
			kind: 'iso',
			install: 'omarchy',
			url: 'https://example.test/omarchy.iso',
			sha256: sha,
			sizeMb: 1,
			...extra,
		})
		const catalogPath = join(root, 'catalog.json')
		await writeFile(
			catalogPath,
			JSON.stringify({
				version: 1,
				images: [image('omarchy-enc', {requiresDiskEncryption: true}), image('omarchy-plain'), image('omarchy-badflag', {requiresDiskEncryption: BOGUS})],
			}),
		)
		const imagesDir = join(dataDir, 'machines', 'images')
		await mkdir(imagesDir, {recursive: true})
		for (const id of ['omarchy-enc', 'omarchy-plain', 'omarchy-badflag']) {
			await writeFile(join(imagesDir, `${id}.iso`), iso)
			await writeFile(join(imagesDir, `${id}.iso.sha256`), `${sha}\n`)
		}
		const calls = []
		const media = {}
		let seedAt = -1
		let diskAt = -1
		const run = async (cmd, args = [], opts = {}) => {
			const line = [cmd, ...args].join(' ')
			calls.push(line)
			if (cmd === 'openssl') return execFileSync('openssl', args, {input: opts.input}).toString()
			if (cmd === 'qemu-img') {
				if (args[0] === 'create') {
					diskAt = calls.length
					await writeFile(args[3], 'blank')
				}
				return 'qemu-img version 9.0\n'
			}
			if (cmd === 'xorriso') {
				const out = args[args.indexOf('-output') + 1]
				const chunks = []
				for (const file of args.slice(args.indexOf('-rock') + 1)) {
					const text = await readFile(join(opts.cwd, file), 'utf8')
					media[file] = text
					chunks.push(text)
				}
				seedAt = calls.length
				await writeFile(out, chunks.join('\n'))
				return ''
			}
			if (cmd === 'virsh') return ''
			throw new Error(`${cmd} not simulated`)
		}
		const machines = createMachines({
			dataDir,
			catalogUrl: `file://${catalogPath}`,
			fetchImpl: async () => {
				throw new Error('the image is already cached')
			},
			run,
			kvmDevice: join(root, 'kvm'),
		})
		await writeFile(join(root, 'kvm'), '')
		await machines.ready
		const images = await machines.procedures['machines.osImages'].run()
		const byId = Object.fromEntries(images.map((image) => [image.id, image]))
		assert.equal(byId['omarchy-enc'].requiresDiskEncryption, true)
		assert.equal(byId['omarchy-plain'].requiresDiskEncryption, undefined)
		assert.equal(byId['omarchy-badflag'].requiresDiskEncryption, undefined)

		const spec = {cores: 1, memoryGb: 1, diskSizeGb: 20, username: 'chris', password: ACCOUNT, connector: false}
		const create = (input) => machines.procedures['machines.create'].run(input)
		const diskChanges = () => calls.filter((line) => /\bqemu-img (?:create|convert|resize)\b/.test(line))
		const qcow = async () => {
			const found = []
			const walk = async (dir) => {
				const entries = await readdir(dir, {withFileTypes: true}).catch(() => [])
				for (const entry of entries) {
					const path = join(dir, entry.name)
					if (entry.isDirectory()) await walk(path)
					else if (entry.name === 'disk.qcow2' || entry.name === 'disk.qcow2.part') found.push(path)
				}
			}
			await walk(dataDir)
			return found
		}
		const settled = async (name) => {
			const end = Date.now() + 5000
			for (;;) {
				const text = await readFile(join(dataDir, 'machines/machines.json'), 'utf8').catch(() => '')
				if (text.includes(`"name": "${name}"`) && !text.includes('"state": "installing"')) return text
				if (Date.now() > end) throw new Error(`timed out waiting for ${name}`)
				await new Promise((resolve) => setTimeout(resolve, 20))
			}
		}

		const before = calls.length
		await assert.rejects(create({...spec, name: 'Missing', osId: 'omarchy-enc'}), (error) => {
			assert.ok(error instanceof RpcError)
			assert.equal(error.code, 'BAD_REQUEST')
			assert.match(error.message, /Enter a disk encryption password/)
			assert.equal(error.message.includes(DISK), false)
			return true
		})
		await assert.rejects(create({...spec, name: 'Broken', osId: 'omarchy-enc', encryptionPassword: 'bad\npass'}), /Enter a disk encryption password/)
		assert.equal(calls.length > before, true)
		assert.equal(diskChanges().length, 0)
		assert.deepEqual(await qcow(), [])
		const refused = await readFile(join(dataDir, 'machines/machines.json'), 'utf8').catch(() => '')
		assert.equal(refused.includes('Missing'), false)
		assert.equal(refused.includes('Broken'), false)

		seedAt = -1
		diskAt = -1
		const {id: encId} = await create({...spec, name: 'Encrypted', osId: 'omarchy-enc', encryptionPassword: DISK})
		const saved = await settled('Encrypted')
		assert.equal(saved.includes('"state": "error"'), false, saved.slice(0, 500))
		assert.ok(seedAt > 0 && diskAt > seedAt, 'the seed is written before the disk is created')
		const creds = JSON.parse(media['user_credentials.json'])
		const config = JSON.parse(media['user_configuration.json'])
		const rootPart = config.disk_config.device_modifications[0].partitions.find((part) => part.fs_type === 'btrfs')
		const bootPart = config.disk_config.device_modifications[0].partitions.find((part) => part.mountpoint === '/boot')
		assert.equal(config.disk_config.disk_encryption.encryption_type, 'luks')
		assert.deepEqual(config.disk_config.disk_encryption.partitions, [rootPart.obj_id])
		assert.equal(config.disk_config.disk_encryption.partitions.includes(bootPart.obj_id), false)
		assert.equal(config.disk_config.disk_encryption.encryption_password, DISK)
		assert.equal(creds.encryption_password, DISK)
		assert.match(creds.users[0].enc_password, /^\$6\$/)
		assert.equal(media['user_credentials.json'].includes(ACCOUNT), false)
		assert.equal(media['user_configuration.json'].includes(ACCOUNT), false)
		assert.equal(saved.includes(DISK), false)
		assert.equal(saved.includes(ACCOUNT), false)
		assert.equal(saved.includes(LEAK), false)
		assert.equal(calls.some((line) => line.includes(DISK)), false)
		assert.ok((await qcow()).length >= 1)
		const seedFile = join(dataDir, 'machines', 'vms', encId, 'seed.iso')
		const xmlPath = join(dataDir, 'machines', 'vms', encId, 'domain.xml')
		assert.equal((await readFile(seedFile, 'utf8')).includes(DISK), true)
		const xmlBefore = await readFile(xmlPath, 'utf8')
		assert.match(xmlBefore, /seed\.iso/)
		assert.match(xmlBefore, /omarchy-enc\.iso/)
		assert.equal(xmlBefore.includes(DISK), false)
		assert.match(saved, /seed\.iso/)

		await machines.procedures['machines.hibernate'].run({id: encId})
		assert.equal((await readFile(seedFile, 'utf8')).includes(DISK), true)
		assert.match(await readFile(xmlPath, 'utf8'), /seed\.iso/)
		const hibernated = await readFile(join(dataDir, 'machines/machines.json'), 'utf8')
		assert.match(hibernated, /"installSeed": true/)
		assert.match(hibernated, /seed\.iso/)

		await rm(seedFile)
		await mkdir(seedFile)
		await machines.procedures['machines.forceStop'].run({id: encId})
		assert.equal((await stat(seedFile)).isDirectory(), true)
		const stuck = await readFile(join(dataDir, 'machines/machines.json'), 'utf8')
		assert.match(stuck, /"installSeed": true/)
		assert.match(stuck, /seed\.iso/)
		const xmlStuck = await readFile(xmlPath, 'utf8')
		assert.match(xmlStuck, /seed\.iso/)

		await rm(seedFile, {recursive: true})
		await writeFile(seedFile, DISK)
		await machines.procedures['machines.forceStop'].run({id: encId})
		await assert.rejects(stat(seedFile))
		const xmlAfter = await readFile(xmlPath, 'utf8')
		assert.equal(xmlAfter.includes('seed.iso'), false)
		assert.match(xmlAfter, /omarchy-enc\.iso/)
		assert.match(xmlAfter, /disk\.qcow2/)
		const afterStop = await readFile(join(dataDir, 'machines/machines.json'), 'utf8')
		assert.equal(afterStop.includes(DISK), false)
		assert.equal(afterStop.includes('seed.iso'), false)
		assert.equal(afterStop.includes('"installSeed"'), false)
		const leftover = []
		const scan = async (dir) => {
			const entries = await readdir(dir, {withFileTypes: true}).catch(() => [])
			for (const entry of entries) {
				const path = join(dir, entry.name)
				if (entry.isDirectory()) await scan(path)
				else if ((await readFile(path).catch(() => Buffer.alloc(0))).includes(DISK)) leftover.push(path)
			}
		}
		await scan(dataDir)
		assert.deepEqual(leftover, [])

		for (const key of Object.keys(media)) delete media[key]
		await create({...spec, name: 'Plain', osId: 'omarchy-plain', encryptionPassword: LEAK})
		const plainSaved = await settled('Plain')
		const plainCreds = JSON.parse(media['user_credentials.json'])
		const plainConfig = JSON.parse(media['user_configuration.json'])
		assert.equal(plainConfig.disk_config.disk_encryption, undefined)
		assert.equal(plainCreds.encryption_password, undefined)
		assert.equal(media['user_credentials.json'].includes(LEAK), false)
		assert.equal(media['user_configuration.json'].includes(LEAK), false)
		assert.equal(plainSaved.includes(LEAK), false)
		assert.match(plainCreds.users[0].enc_password, /^\$6\$/)

		for (const key of Object.keys(media)) delete media[key]
		await create({...spec, name: 'Bad flag', osId: 'omarchy-badflag'})
		const flagged = await settled('Bad flag')
		assert.equal(JSON.parse(media['user_configuration.json']).disk_config.disk_encryption, undefined)
		assert.equal(JSON.parse(media['user_credentials.json']).encryption_password, undefined)
		assert.equal(flagged.includes(BOGUS), false)
		assert.equal(media['user_credentials.json'].includes(BOGUS), false)
		assert.equal(media['user_configuration.json'].includes(BOGUS), false)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})
