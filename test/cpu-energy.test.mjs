import assert from 'node:assert/strict'
import {beforeEach, test} from 'node:test'

import {createHelper} from '../helper/helper.mjs'
import {isPackageZone, packageWatts, sumWatts} from '../omarchyd/cpu-energy.mjs'
import {forgetPackagePower, packagePower} from '../omarchyd/system.mjs'

const user = {name: 'joseph', uid: 1000, gid: 1000, home: '/home/joseph'}
const root = '/sys/class/powercap'

function files() {
	return {
		[`${root}/intel-rapl:0/name`]: 'package-0\n',
		[`${root}/intel-rapl:0/energy_uj`]: '1000\n',
		[`${root}/intel-rapl:0/max_energy_range_uj`]: '65532610987\n',
		[`${root}/intel-rapl:0:0/name`]: 'core\n',
		[`${root}/intel-rapl:0:0/energy_uj`]: '400\n',
		[`${root}/intel-rapl:0:0/max_energy_range_uj`]: '65532610987\n',
		[`${root}/intel-rapl/name`]: 'package-0\n',
		[`${root}/not-a-zone/name`]: 'package-9\n',
		[`${root}/not-a-zone/energy_uj`]: '1\n',
		[`${root}/intel-rapl:0/../../etc/passwd`]: 'root:x:0:0\n',
	}
}

function fsFor(stored) {
	return {
		readdir: async (dir) => {
			const prefix = `${dir.replace(/\/$/, '')}/`
			const kids = new Set()
			for (const path of Object.keys(stored)) {
				if (path.startsWith(prefix)) kids.add(path.slice(prefix.length).split('/')[0])
			}
			return [...kids]
		},
		readFile: async (path) => {
			if (!(path in stored)) throw Object.assign(new Error('ENOENT'), {code: 'ENOENT'})
			return stored[path]
		},
	}
}

test('cpu-energy returns package and core, and ignores a path', async () => {
	const helper = createHelper({user, fs: fsFor(files())})
	const zones = JSON.parse(await helper.handle('cpu-energy')).zones
	assert.deepEqual(zones.map((zone) => zone.name).sort(), ['core', 'package-0', 'package-9'])
	await assert.rejects(() => helper.handle('cpu-energy', ['/etc/passwd']), /no arguments/)
})

test('a package counter is found by its name, not by an Intel directory', async () => {
	const stored = {
		[`${root}/amd-rapl:0/name`]: 'package-0\n',
		[`${root}/amd-rapl:0/energy_uj`]: '1000\n',
		[`${root}/amd-rapl:0/max_energy_range_uj`]: '100\n',
		[`${root}/amd-rapl:0:0/name`]: 'core\n',
		[`${root}/amd-rapl:0:0/energy_uj`]: '10\n',
		[`${root}/psys/name`]: 'psys\n',
		[`${root}/psys/energy_uj`]: '50\n',
		'/sys/class/hwmon/hwmon0/energy1_label': 'Esocket0\n',
		'/sys/class/hwmon/hwmon0/energy1_input': '999\n',
	}
	const zones = JSON.parse(await createHelper({user, fs: fsFor(stored)}).handle('cpu-energy')).zones
	assert.deepEqual(zones.map((zone) => zone.name).sort(), ['core', 'package-0', 'psys'])
	assert.equal(isPackageZone('Esocket0'), true)
	assert.equal(isPackageZone('Ecore000'), false)
	assert.equal(isPackageZone('psys'), false)
	assert.equal(packageWatts([{name: 'Esocket0', energy: 0, max: null}], [{name: 'Esocket0', energy: 20_000_000, max: null}], 1), 20)
	assert.equal(sumWatts([13.3, null, 11.8]), 25.1)
})

test('a socket energy counter is used when powercap has no package', async () => {
	const stored = {
		'/sys/class/hwmon/hwmon0/energy1_label': 'Esocket0\n',
		'/sys/class/hwmon/hwmon0/energy1_input': '1000\n',
		'/sys/class/hwmon/hwmon0/energy2_label': 'Ecore000\n',
		'/sys/class/hwmon/hwmon0/energy2_input': '400\n',
		'/sys/class/hwmon/hwmon0/device/power': 'nope\n',
	}
	const zones = JSON.parse(await createHelper({user, fs: fsFor(stored)}).handle('cpu-energy')).zones
	assert.deepEqual(zones.map((zone) => zone.name).sort(), ['Ecore000', 'Esocket0'])
})

test('package watts count the package once when the counter wraps', () => {
	const max = 100_000_000
	const prev = [
		{name: 'package-0', energy: max - 5_000_000, max},
		{name: 'core', energy: 0, max},
	]
	const next = [
		{name: 'package-0', energy: 15_000_000, max},
		{name: 'core', energy: 20_000_000, max},
	]
	assert.equal(packageWatts(prev, next, 1), 20)
	assert.equal(packageWatts(prev, next, 0), null)
	assert.equal(packageWatts([{name: 'core', energy: 0, max}], [{name: 'core', energy: 20_000_000, max}], 1), null)
})

test('two helper reads become watts, and a failure stays empty', async () => {
	forgetPackagePower()
	let energy = 0
	const read = async () => [
		{name: 'package-0', energy, max: 1e15},
		{name: 'core', energy, max: 1e15},
	]
	assert.deepEqual(await packagePower({read, now: () => 0}), {watts: null})
	energy = 20_000_000
	assert.deepEqual(await packagePower({read, now: () => 1000}), {watts: 20})
	forgetPackagePower()
	assert.deepEqual(await packagePower({read: async () => { throw new Error('Unknown action: cpu-energy') }, now: () => 0}), {watts: null})
})

beforeEach(() => forgetPackagePower())
