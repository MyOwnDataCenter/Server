import assert from 'node:assert/strict'
import {mkdtemp, readFile, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {createMachines, findChecksum} from '../omarchyd/machines.mjs'
import {statReadings} from '../web/src/fleet/statView.ts'
import {swarmGaugeItems} from '../web/src/swarm/gauges.ts'
import {memoryUsage} from '../omarchyd/system.mjs'

test('publisher checksum lines match the catalog filenames', () => {
	assert.equal(
		findChecksum('563932158571f5e7cd42834aa54f8027be198653844125b7467756a5ec5aa651  Leap-16.1-Minimal-VM.x86_64-Cloud.qcow2\n', 'Leap-16.1-Minimal-VM.x86_64-Cloud.qcow2', 'sha256'),
		'563932158571f5e7cd42834aa54f8027be198653844125b7467756a5ec5aa651',
	)
	assert.equal(
		findChecksum('SHA256 (Rocky-10-GenericCloud-Base-10.3-20261112.0.x86_64.qcow2) = 68eae06d402c8b19e7dca06e85bdc43a3476089afa3ee20d93d0d43cf9871e9e\n', 'Rocky-10-GenericCloud-Base-10.3-20261112.0.x86_64.qcow2', 'sha256'),
		'68eae06d402c8b19e7dca06e85bdc43a3476089afa3ee20d93d0d43cf9871e9e',
	)
})

test('the catalog offers the agreed systems and keeps installer ISOs manual', async () => {
	const root = await mkdtemp(join(tmpdir(), 'catalog-os-'))
	try {
		const machines = createMachines({
			dataDir: root,
			run: async () => '',
			kvmDevice: join(root, 'kvm'),
			catalogUrl: 'https://example.invalid/catalog.json',
			fetchImpl: async () => ({ok: false}),
		})
		const images = await machines.procedures['machines.osImages'].run()
		const byId = Object.fromEntries(images.map((image) => [image.id, image]))
		assert.equal(byId['omarchy-4.0.4-amd64'], undefined)
		assert.equal(byId['omarchy-4.5.0-amd64'].requiresCredentials, true)
		assert.equal(byId['omarchy-4.5.0-amd64'].manualSetup, false)
		assert.equal(byId['omarchy-4.5.0-amd64'].requiresDiskEncryption, undefined)
		assert.equal(byId['omarchy-4.6.1-amd64'].requiresDiskEncryption, true)
		assert.equal(byId['omarchy-4.6.0-amd64'], undefined)
		assert.equal(byId['omarchy-4.5.0-amd64'].version, '4.5.0')
		assert.equal(byId['linuxmint-22.3-cinnamon-amd64'], undefined)
		assert.equal(byId['cachyos-desktop-amd64'].requiresCredentials, false)
		assert.equal(byId['cachyos-desktop-amd64'].manualSetup, true)
		for (const id of ['opensuse-leap-16.1-amd64', 'rocky-10-server-amd64', 'debian-12-server-amd64', 'ubuntu-22.04-server-amd64']) {
			assert.equal(byId[id].requiresCredentials, true, id)
			assert.equal(byId[id].manualSetup, undefined, id)
			assert.equal(byId[id].platform, 'linux', id)
		}
		const catalog = JSON.parse(await readFile(new URL('../omarchyd/machine-catalog.json', import.meta.url), 'utf8'))
		assert.equal(catalog.images.some((image) => image.id === 'omarchy-4.6.1-amd64'), false)
		assert.equal(catalog.encryptedImages.find((image) => image.id === 'omarchy-4.6.1-amd64').requiresDiskEncryption, true)
		const omarchy = catalog.images.find((image) => image.id === 'omarchy-4.5.0-amd64')
		assert.equal(omarchy.install, 'omarchy')
		assert.equal(omarchy.url, 'https://iso.omarchy.org/omarchy-4.5.0-x86.iso')
		assert.equal(catalog.images.find((image) => image.id === 'linuxmint-22.3-cinnamon-amd64'), undefined)
		assert.equal(catalog.images.find((image) => image.id === 'cachyos-desktop-amd64').install, 'manual')
		for (const id of ['opensuse-leap-16.1-amd64', 'rocky-10-server-amd64', 'debian-12-server-amd64', 'ubuntu-22.04-server-amd64']) assert.equal(catalog.images.find((image) => image.id === id).kind, 'cloud')
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a fetched catalog offers an encrypted image that current servers never read', async () => {
	const root = await mkdtemp(join(tmpdir(), 'catalog-encrypted-'))
	try {
		const image = (id, extra = {}) => ({
			id,
			name: 'Omarchy',
			arch: 'amd64',
			kind: 'iso',
			install: 'omarchy',
			url: 'https://example.test/omarchy.iso',
			sha256: 'a'.repeat(64),
			...extra,
		})
		const fetchCatalog = async (body) => {
			const machines = createMachines({
				dataDir: join(root, body.images[0].id),
				run: async () => '',
				kvmDevice: join(root, 'kvm'),
				catalogUrl: 'https://example.invalid/catalog.json',
				fetchImpl: async () => ({ok: true, json: async () => body}),
			})
			return machines.procedures['machines.osImages'].run()
		}
		const offered = await fetchCatalog({
			version: 1,
			images: [image('ubuntu-plain', {name: 'Ubuntu', kind: 'cloud'}), image('omarchy-4.6.1-amd64', {version: '4.6.1'}), image('omarchy-4.5.0-amd64', {version: '4.5.0'})],
			encryptedImages: [image('omarchy-4.6.1-amd64', {version: '4.6.1', requiresDiskEncryption: true}), {id: 'not an id'}, 'nope', image('sneaky-iso', {install: 'nope'})],
		})
		assert.deepEqual(
			offered.map((row) => row.id),
			['ubuntu-plain', 'omarchy-4.6.1-amd64', 'omarchy-4.5.0-amd64'],
		)
		assert.equal(offered.find((row) => row.id === 'omarchy-4.6.1-amd64').requiresDiskEncryption, true)
		assert.equal(offered.find((row) => row.id === 'omarchy-4.5.0-amd64').requiresDiskEncryption, undefined)
		const plain = await fetchCatalog({version: 1, images: [image('omarchy-4.5.0-amd64')], encryptedImages: 'ignored'})
		assert.deepEqual(plain.map((row) => row.id), ['omarchy-4.5.0-amd64'])
		assert.equal(plain[0].requiresDiskEncryption, undefined)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a swap reading is the same stat on every view, and a machine without swap omits it', async () => {
	const withSwap = swarmGaugeItems({cpu: 10, mem: {total: 100, used: 40}, swap: {total: 50, used: 10}, disks: []})
	const readings = statReadings({gauges: withSwap, temp: null, diskSizeGb: null})
	assert.deepEqual(
		readings.map((reading) => reading.label),
		['CPU', 'Memory', 'Swap'],
	)
	assert.equal(readings.find((reading) => reading.label === 'Swap').icon, 'swap')
	assert.equal(readings.find((reading) => reading.label === 'Swap').text, '20%')
	const text = await readFile('/proc/meminfo', 'utf8')
	const total = Number(/^SwapTotal:\s+(\d+)/m.exec(text)?.[1] ?? 0) * 1024
	const mem = await memoryUsage()
	assert.ok(mem.size > 0)
	if (total > 0) {
		assert.equal(mem.swap.total, total)
		assert.ok(mem.swap.used >= 0 && mem.swap.used <= total)
	} else assert.equal(mem.swap, undefined)
})
