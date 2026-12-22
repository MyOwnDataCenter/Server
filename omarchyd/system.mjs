import {execFile} from 'node:child_process'
import {readFile, readdir, stat, statfs} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {packageWatts} from './cpu-energy.mjs'
import {createThermalWatch, readThermalProbes, sensorsFromProbes} from './thermal.mjs'

const SERVER_HELPER = '/usr/local/libexec/omarchy-server/helper.mjs'

const sh = (cmd, args, timeout = 10_000) =>
	new Promise((resolve) => execFile(cmd, args, {timeout, maxBuffer: 8 * 1024 * 1024}, (error, stdout) => resolve(error && !stdout ? '' : String(stdout))))

const read = (p) => readFile(p, 'utf8').catch(() => '')

const CPU_SAMPLE_MS = 1000
let lastCpu = null
let lastCpuAt = -Infinity
let lastCpuResult = null
let cpuGen = 0
export function forgetCpu() {
	cpuGen++
	lastCpu = null
	lastCpuAt = -Infinity
	lastCpuResult = null
}
export function cpuFromStat(line) {
	const n = line.trim().split(/\s+/).slice(1).map(Number)
	const idle = (n[3] ?? 0) + (n[4] ?? 0)
	const total = n.slice(0, 8).reduce((a, b) => a + (b || 0), 0)
	return {idle, total}
}
async function cpuSample(readText) {
	const line = (await readText('/proc/stat')).split('\n')[0]
	return cpuFromStat(line)
}
function cpuResult(pct) {
	const threads = os.cpus().length
	return {threads, totalUsed: pct, system: pct, apps: [], machines: []}
}
export async function cpuUsage({read: readText = read, now = Date.now} = {}) {
	const gen = cpuGen
	const t = now()
	if (lastCpu && t - lastCpuAt >= 0 && t - lastCpuAt < CPU_SAMPLE_MS) return lastCpuResult
	const sample = await cpuSample(readText)
	if (gen !== cpuGen) return lastCpuResult ?? cpuResult(0)
	const prev = lastCpu
	const prevAt = lastCpuAt
	lastCpu = sample
	lastCpuAt = t
	if (!prev || t - prevAt < 0) {
		lastCpuResult = cpuResult(0)
		return lastCpuResult
	}
	const dTotal = sample.total - prev.total
	const used = dTotal > 0 ? (100 * (dTotal - (sample.idle - prev.idle))) / dTotal : 0
	const pct = Math.round(Math.max(0, Math.min(100, used)) * 10) / 10
	lastCpuResult = cpuResult(pct)
	return lastCpuResult
}
void cpuUsage()

export async function memoryUsage() {
	const info = Object.fromEntries(
		(await read('/proc/meminfo'))
			.split('\n')
			.map((l) => /^(\w+):\s+(\d+)/.exec(l))
			.filter(Boolean)
			.map((m) => [m[1], Number(m[2]) * 1024]),
	)
	const size = info.MemTotal ?? os.totalmem()
	const used = size - (info.MemAvailable ?? os.freemem())
	const swapTotal = info.SwapTotal ?? 0
	const swap = swapTotal > 0 ? {total: swapTotal, used: Math.max(0, swapTotal - (info.SwapFree ?? 0))} : undefined
	return {size, totalUsed: used, system: used, apps: [], machines: [], ...(swap ? {swap} : {})}
}

let breakdown = {at: 0, running: null, apps: 0, machines: 0, files: 0}
async function duBytes(paths, {unshare = false} = {}) {
	if (!paths.length) return 0
	const args = ['-n', '19', ...(unshare ? ['podman', 'unshare'] : []), 'du', '-s', '-B1', '--one-file-system', '-c', ...paths]
	const out = await sh('nice', args, 10 * 60_000)
	const total = out.trim().split('\n').pop()?.split('\t')[0]
	return Number(total) || 0
}
async function measure(home, dataDir) {
	const present = async (dir) => ((await readdir(dir).catch(() => null)) ? [dir] : [])
	const containers = await present(join(home, '.local/share/containers/storage'))
	const appData = dataDir ? await present(join(dataDir, 'apps')) : []
	const apps = (containers.length ? (await duBytes(containers, {unshare: true})) || (await duBytes(containers)) : 0) + (await duBytes(appData, {unshare: true}).then((n) => n || duBytes(appData)))
	const machines = dataDir ? await duBytes(await present(join(dataDir, 'machines'))) : 0
	const visible = ((await readdir(home).catch(() => [])) ?? []).filter((n) => !n.startsWith('.')).map((n) => join(home, n))
	const files = await duBytes(visible)
	breakdown = {at: Date.now(), running: null, apps, machines, files}
}

let driveCache = {at: 0, value: null}
export const forgetDrive = () => (driveCache = {at: 0, value: null})
const MB = 1024 * 1024
export function unusedDriveBytes({diskSize, partSizes, fsPartitionSize, fsSize}) {
	const parts = (partSizes ?? []).map(Number).filter((n) => Number.isFinite(n) && n > 0)
	const partLag = parts.length ? Math.max(0, Number(diskSize) - parts.reduce((t, n) => t + n, 0)) : 0
	const rawFs = fsPartitionSize && fsSize ? Number(fsPartitionSize) - Number(fsSize) : 0
	const fsThreshold = Math.max(1024 * MB, Number(fsPartitionSize || 0) * 0.06)
	const fsLag = rawFs > fsThreshold ? rawFs : 0
	return (partLag > 256 * MB ? partLag : 0) + fsLag
}
async function driveOf(path, fsSize) {
	if (Date.now() - driveCache.at < 60_000) return driveCache.value
	let value = null
	try {
		const [source, fstype] = (await sh('findmnt', ['-n', '-o', 'SOURCE,FSTYPE', '-T', path])).trim().split(/\s+/)
		const dev = (source ?? '').replace(/\[.*\]$/, '')
		if (dev.startsWith('/dev/')) {
			const chain = JSON.parse((await sh('lsblk', ['-J', '-b', '-s', '-o', 'NAME,PATH,SIZE,TYPE', dev])) || '{}').blockdevices?.[0]
			const layers = []
			for (let n = chain; n; n = n.children?.[0]) layers.push(n)
			const disk = layers.find((n) => n.type === 'disk')
			const part = layers.find((n) => n.type === 'part')
			const crypt = layers.find((n) => n.type === 'crypt')
			const fsDevice = layers[0]
			if (disk) {
				const tree = JSON.parse((await sh('lsblk', ['-J', '-b', '-o', 'NAME,PATH,SIZE,TYPE,START', disk.path])) || '{}').blockdevices?.[0]
				const parts = (tree?.children ?? []).filter((c) => c.type === 'part')
				const last = parts.reduce((a, c) => (Number(c.start ?? 0) > Number(a?.start ?? -1) ? c : a), null)
				const steps = []
				const partLag = parts.length ? Number(disk.size) - parts.reduce((t, c) => t + Number(c.size || 0), 0) : 0
				if (part && partLag > 256 * MB) steps.push(last?.name === part.name ? 'partition' : 'partition-not-last')
				if (crypt && part && Number(part.size) - Number(crypt.size) > 256 * MB) steps.push('encryption')
				if (fsSize && Number(fsDevice.size) - fsSize > Math.max(1024 * MB, Number(fsDevice.size) * 0.06)) steps.push('filesystem')
				if (crypt && part && partLag > 256 * MB && !steps.includes('encryption')) steps.push('encryption')
				if (part && partLag > 256 * MB && !steps.includes('filesystem')) steps.push('filesystem')
				const notInUse = unusedDriveBytes({diskSize: Number(disk.size), partSizes: parts.map((c) => Number(c.size || 0)), fsPartitionSize: part ? Number(part.size) : 0, fsSize})
				const partNumber = part ? Number(/(\d+)$/.exec(part.name)?.[1]) : null
				value = {
					name: disk.path,
					size: Number(disk.size),
					notInUse,
					steps: [...new Set(steps)],
					partition: part?.path ?? null,
					partitionNumber: Number.isInteger(partNumber) ? partNumber : null,
					encrypted: crypt ? crypt.name : null,
					filesystem: fstype ?? null,
				}
			}
		}
	} catch {
		value = null
	}
	driveCache = {at: Date.now(), value}
	return value
}

export async function diskUsage(path, {dataDir} = {}) {
	const s = await statfs(path)
	const size = s.blocks * s.bsize
	const available = s.bavail * s.bsize
	const used = size - s.bfree * s.bsize
	if (!breakdown.running && Date.now() - breakdown.at > 10 * 60_000) breakdown.running = measure(path, dataDir).catch(() => (breakdown.running = null))
	const {apps, machines, files} = breakdown
	const measured = Math.min(used, apps + machines + files)
	return {
		size,
		totalUsed: used,
		available,
		system: used - measured,
		files: breakdown.at ? Math.min(files, used) : 0,
		apps: breakdown.at && apps ? [{id: 'apps', name: 'Apps', used: Math.min(apps, used)}] : [],
		machines: breakdown.at && machines ? [{id: 'machines', name: 'Machines', used: Math.min(machines, used)}] : [],
		measuring: !breakdown.at,
		drive: await driveOf(path, size),
		drives: await extraDrives(path),
	}
}

const unescapeMount = (p) => p.replace(/\\([0-7]{3})/g, (_m, o) => String.fromCharCode(parseInt(o, 8)))
export async function extraDrives(home, {mountsText, user = os.userInfo().username, fsStat = statfs, pathStat = stat} = {}) {
	const text = mountsText ?? (await read('/proc/self/mounts'))
	const media = join('/run/media', user)
	const homeDev = await pathStat(home).then((s) => s.dev, () => null)
	const seen = new Set()
	const out = []
	for (const line of text.split('\n')) {
		const mount = unescapeMount(line.split(' ')[1] ?? '')
		const inMedia = mount.startsWith(media + '/') && !mount.slice(media.length + 1).includes('/')
		const inHome = mount.startsWith(home + '/')
		if (!inMedia && !inHome) continue
		const st = await pathStat(mount).catch(() => null)
		if (!st || st.dev === homeDev || seen.has(st.dev)) continue
		seen.add(st.dev)
		const f = await fsStat(mount).catch(() => null)
		if (!f || !f.blocks) continue
		const size = f.blocks * f.bsize
		out.push({
			name: mount.split('/').pop(),
			folder: inMedia ? `/External/${mount.slice(media.length + 1)}` : `/Home${mount.slice(home.length)}`,
			size,
			used: size - f.bfree * f.bsize,
			available: f.bavail * f.bsize,
		})
	}
	return out
}

let virtual = null
async function isVirtual() {
	if (virtual !== null) return virtual
	const v = (await sh('systemd-detect-virt', ['--vm'])).trim()
	if (v) virtual = v !== 'none'
	else virtual = /qemu|kvm|vmware|virtualbox|innotek|xen|microsoft|parallels|bochs/i.test(`${await read('/sys/class/dmi/id/sys_vendor')} ${await read('/sys/class/dmi/id/product_name')}`)
	return virtual
}

const thermalWatch = createThermalWatch()
export async function cpuTemperature({list = readdir, read: readText = read, watch = thermalWatch} = {}) {
	const sensors = watch.observe(sensorsFromProbes(await readThermalProbes({list, read: readText})))
	const headline = sensors.find((sensor) => sensor.id === 'processor') ?? sensors.filter((sensor) => sensor.kind === 'processor').sort((a, b) => b.celsius - a.celsius)[0]
	if (!headline) return {warning: 'normal', temperature: null, reason: (await isVirtual()) ? 'virtual' : 'no-sensor', sensors}
	const temperature = Math.round(headline.celsius)
	return {warning: temperature >= 90 ? 'hot' : temperature >= 80 ? 'warm' : 'normal', temperature, sensors}
}

const num = (s) => {
	if (s == null) return null
	const t = String(s).trim()
	if (!t || t === '[N/A]' || /^n\/?a$/i.test(t)) return null
	const n = Number(t)
	return Number.isFinite(n) ? n : null
}

function nvidiaGpu(line) {
	const parts = line.split(',').map((s) => s.trim())
	if (parts.length < 7) return null
	const [index, name, uuid, used, memUsed, memTotal, temp] = parts
	const i = num(index)
	if (i == null || !name) return null
	const mib = (v) => {
		const n = num(v)
		return n == null ? null : Math.round(n * 1024 * 1024)
	}
	const t = num(temp)
	const draw = parts.length >= 8 ? num(parts[7]) : null
	return {
		id: uuid || `nvidia-${i}`,
		index: i,
		name,
		used: num(used),
		memoryUsed: mib(memUsed),
		memoryTotal: mib(memTotal),
		temperature: t == null ? null : Math.round(t),
		power: draw == null ? null : Math.round(draw * 10) / 10,
	}
}

async function nvidiaGpus(run) {
	const out = await run('nvidia-smi', ['--query-gpu=index,name,uuid,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw', '--format=csv,noheader,nounits'], 8_000)
	const gpus = []
	for (const line of String(out).split('\n')) {
		if (!line.trim()) continue
		const g = nvidiaGpu(line)
		if (g) gpus.push(g)
	}
	return gpus
}

const VENDOR_NVIDIA = '0x10de'
const VENDOR_AMD = '0x1002'
const VENDOR_INTEL = '0x8086'

function pciVendor(text) {
	return String(text ?? '').trim().toLowerCase()
}

function drmFallbackName(vendor, card) {
	if (vendor === VENDOR_INTEL) return 'Intel Graphics'
	if (vendor === VENDOR_AMD) return 'AMD Graphics'
	if (vendor === VENDOR_NVIDIA) return 'NVIDIA Graphics'
	return card
}

async function drmGpus(list, readText, {skipVendors = new Set()} = {}) {
	const names = await list('/sys/class/drm').catch(() => [])
	const cards = names.filter((n) => /^card\d+$/.test(n)).sort((a, b) => Number(a.slice(4)) - Number(b.slice(4)))
	const gpus = []
	for (const card of cards) {
		const dir = `/sys/class/drm/${card}/device`
		const vendor = pciVendor(await readText(`${dir}/vendor`))
		if (skipVendors.has(vendor)) continue
		const used = num(await readText(`${dir}/gpu_busy_percent`))
		let memoryUsed = num(await readText(`${dir}/mem_info_vram_used`))
		let memoryTotal = num(await readText(`${dir}/mem_info_vram_total`))
		if (memoryTotal == null) {
			const lmemTotal = num(await readText(`${dir}/lmem_total_bytes`))
			const lmemFree = num(await readText(`${dir}/lmem_free_bytes`))
			if (lmemTotal != null) {
				memoryTotal = lmemTotal
				memoryUsed = lmemFree == null ? null : Math.max(0, lmemTotal - lmemFree)
			}
		}
		let temperature = null
		let power = null
		for (const hw of await list(`${dir}/hwmon`).catch(() => [])) {
			if (temperature == null) {
				const t = num(await readText(`${dir}/hwmon/${hw}/temp1_input`))
				if (t != null) temperature = Math.round(t / 1000)
			}
			if (power == null) {
				const p = num(await readText(`${dir}/hwmon/${hw}/power1_average`))
				if (p != null) power = Math.round((p / 1e6) * 10) / 10
			}
		}
		const product = (await readText(`${dir}/product_name`)).trim()
		const name = product || drmFallbackName(vendor, card)
		const reading = used != null || memoryUsed != null || memoryTotal != null
		if (!reading && vendor !== VENDOR_INTEL) continue
		gpus.push({id: `drm-${card}`, index: Number(card.slice(4)), name, used, memoryUsed, memoryTotal, temperature, power})
	}
	return gpus
}

const PCI = '/sys/bus/pci/devices'
const NVIDIA_SMI_MS = 3000
let lastNvidia = null
let lastNvidiaAt = -Infinity
export function forgetGpus() {
	lastNvidia = null
	lastNvidiaAt = -Infinity
}
export async function nvidiaAsleep({list = readdir, read: readText = read} = {}) {
	let found = false
	for (const d of await list(PCI).catch(() => [])) {
		if ((await readText(`${PCI}/${d}/vendor`)).trim().toLowerCase() !== '0x10de') continue
		if (!(await readText(`${PCI}/${d}/class`)).trim().startsWith('0x03')) continue
		found = true
		if ((await readText(`${PCI}/${d}/power/runtime_status`)).trim() !== 'suspended') return false
	}
	return found
}

export async function gpuUsage({run = sh, list = readdir, read: readText = read, now = Date.now} = {}) {
	try {
		const t = now()
		let nvidia
		if (lastNvidia && (await nvidiaAsleep({list, read: readText}))) {
			nvidia = lastNvidia.map((g) => ({...g, used: 0, memoryUsed: 0, temperature: null, power: null}))
			lastNvidiaAt = -Infinity
		} else if (lastNvidia && t - lastNvidiaAt < NVIDIA_SMI_MS) {
			nvidia = lastNvidia
		} else {
			nvidia = await nvidiaGpus(run)
			lastNvidia = nvidia.length ? nvidia : null
			lastNvidiaAt = t
		}
		const skipVendors = nvidia.length ? new Set([VENDOR_NVIDIA]) : new Set()
		const others = await drmGpus(list, readText, {skipVendors})
		return {gpus: [...nvidia, ...others].map((g, i) => ({...g, index: i}))}
	} catch {
		return {gpus: []}
	}
}

let lastEnergy = null
let lastEnergyAt = 0
let lastPackageWatts = null
export function forgetPackagePower() {
	lastEnergy = null
	lastEnergyAt = 0
	lastPackageWatts = null
}
function defaultCpuEnergy() {
	return new Promise((resolve, reject) => {
		execFile('sudo', ['-n', SERVER_HELPER, 'cpu-energy'], {timeout: 3_000, env: {...process.env, LC_ALL: 'C'}}, (error, stdout, stderr) => {
			if (error) reject(new Error((stderr || error.message || 'helper failed').toString().trim().split('\n')[0]))
			else resolve(String(stdout))
		})
	}).then((text) => {
		const data = JSON.parse(text)
		if (!Array.isArray(data?.zones)) throw new Error('helper failed')
		return data.zones
	})
}
export async function packagePower({read = defaultCpuEnergy, now = Date.now} = {}) {
	let zones
	try {
		zones = await read()
	} catch {
		return {watts: null}
	}
	if (!Array.isArray(zones)) return {watts: null}
	const t = now()
	const prev = lastEnergy
	const prevAt = lastEnergyAt
	lastEnergy = zones
	lastEnergyAt = t
	if (!prev || t - prevAt < 500) return {watts: lastPackageWatts}
	const watts = packageWatts(prev, zones, (t - prevAt) / 1000)
	if (watts != null) lastPackageWatts = watts
	return {watts: lastPackageWatts}
}

const POWER_SUPPLY = '/sys/class/power_supply'
const BATTERY_STATUS = {
	charging: 'charging',
	discharging: 'discharging',
	full: 'full',
	'not charging': 'not-charging',
}

export async function batteryUsage({list = readdir, read: readText = read} = {}) {
	try {
		const names = [...(await list(POWER_SUPPLY).catch(() => []))].sort()
		const batteries = []
		for (const id of names) {
			const dir = `${POWER_SUPPLY}/${id}`
			const type = (await readText(`${dir}/type`)).trim()
			if (!/^battery$/i.test(type)) continue
			if ((await readText(`${dir}/present`)).trim() === '0') continue
			const scope = (await readText(`${dir}/scope`)).trim()
			if (scope && /^device$/i.test(scope)) continue
			const status = BATTERY_STATUS[(await readText(`${dir}/status`)).trim().toLowerCase()] ?? 'unknown'
			const model = (await readText(`${dir}/model_name`)).trim()
			const manufacturer = (await readText(`${dir}/manufacturer`)).trim()
			const capacity = num(await readText(`${dir}/capacity`))
			let energyNow = num(await readText(`${dir}/energy_now`))
			let energyFull = num(await readText(`${dir}/energy_full`))
			let powerNow = num(await readText(`${dir}/power_now`))
			const chargeNow = num(await readText(`${dir}/charge_now`))
			const chargeFull = num(await readText(`${dir}/charge_full`))
			const currentNow = num(await readText(`${dir}/current_now`))
			const voltageNow = num(await readText(`${dir}/voltage_now`))
			if (energyNow == null && chargeNow != null && voltageNow != null) energyNow = (chargeNow * voltageNow) / 1e6
			if (energyFull == null && chargeFull != null && voltageNow != null) energyFull = (chargeFull * voltageNow) / 1e6
			if (powerNow == null && currentNow != null && voltageNow != null) powerNow = (currentNow * voltageNow) / 1e6
			let percent = capacity
			if (percent == null && energyNow != null && energyFull > 0) percent = (100 * energyNow) / energyFull
			if (percent != null) percent = Math.round(Math.max(0, Math.min(100, percent)))
			let secondsRemaining = null
			if (powerNow > 0 && energyNow != null) {
				if (status === 'discharging') secondsRemaining = Math.round((energyNow / powerNow) * 3600)
				else if (status === 'charging' && energyFull > energyNow) secondsRemaining = Math.round(((energyFull - energyNow) / powerNow) * 3600)
			}
			batteries.push({
				id,
				index: batteries.length,
				name: model || manufacturer || id,
				percent,
				status,
				secondsRemaining,
				power: powerNow == null ? null : Math.round((powerNow / 1e6) * 10) / 10,
				energyNow: energyNow == null ? null : Math.round(energyNow),
				energyFull: energyFull == null ? null : Math.round(energyFull),
			})
		}
		return {batteries}
	} catch {
		return {batteries: []}
	}
}

export const virtualInterface = /^(lo|docker|podman|veth|virbr|br-|cni|incusbr|lxcbr|lxdbr)/i

export function ipAddresses() {
	const out = []
	for (const [name, list] of Object.entries(os.networkInterfaces())) {
		if (virtualInterface.test(name)) continue
		for (const a of list ?? []) if (a.family === 'IPv4' && !a.internal) out.push(a.address)
	}
	return out
}

export async function deviceName() {
	const vendor = (await read('/sys/class/dmi/id/sys_vendor')).trim()
	const product = (await read('/sys/class/dmi/id/product_name')).trim()
	if (product && !/to be filled|system product name|default string/i.test(product)) {
		return /qemu|kvm|virtual|vmware/i.test(`${vendor} ${product}`) ? 'Virtual machine' : product
	}
	return os.hostname()
}

let lastNet = null
export function ratesFromNetDev(text, prev, t) {
	let rx = 0
	let tx = 0
	let seen = false
	for (const line of String(text).split('\n').slice(2)) {
		const parts = line.split(':')
		if (parts.length < 2) continue
		const name = parts[0].trim()
		if (!name || name === 'lo') continue
		const n = parts[1].trim().split(/\s+/).map(Number)
		if (n.length < 9 || !Number.isFinite(n[0]) || !Number.isFinite(n[8])) continue
		seen = true
		rx += n[0]
		tx += n[8]
	}
	if (!seen) return {rx: null, tx: null, mark: prev}
	const mark = {t, rx, tx}
	if (!prev || t <= prev.t || rx < prev.rx || tx < prev.tx) return {rx: null, tx: null, mark}
	const secs = (t - prev.t) / 1000
	return {rx: Math.round((rx - prev.rx) / secs), tx: Math.round((tx - prev.tx) / secs), mark}
}
export async function networkRates({readText = read, now = Date.now} = {}) {
	const text = await readText('/proc/net/dev')
	const out = ratesFromNetDev(text, lastNet, now())
	if (out.mark) lastNet = out.mark
	return {rx: out.rx, tx: out.tx}
}

export async function osRelease() {
	const lines = Object.fromEntries(
		(await read('/etc/os-release'))
			.split('\n')
			.map((l) => /^(\w+)=["']?(.*?)["']?$/.exec(l))
			.filter(Boolean)
			.map((m) => [m[1], m[2]]),
	)
	return {id: lines.ID ?? 'linux', pretty: lines.PRETTY_NAME ?? 'Linux'}
}
