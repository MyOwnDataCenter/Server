import {readFile, statfs} from 'node:fs/promises'
import {join} from 'node:path'

import {readJsonState, writeAtomic} from './atomic.mjs'
import {cpuFromStat, memoryUsage, ratesFromNetDev} from './system.mjs'

export const DAY = {stepMs: 60_000, keep: 1440}
export const WEEK = {stepMs: 300_000, keep: 2016}
const SAVE_EVERY_MS = 5 * 60_000
const RATE_MAX_MS = DAY.stepMs + 15_000
const CLOCK_SKEW_MS = 5_000
const BREAK_MS = 3 * DAY.stepMs
const KEYS = ['cpu', 'memPct', 'diskPct', 'gpuPct', 'netRx', 'netTx', 'power']
const LIVE_KEYS = ['gpuPct', 'power']
const BUCKET = WEEK.stepMs / DAY.stepMs

const tenth = (n) => Math.round(n * 10) / 10
const pct = (used, size) => (size > 0 ? tenth(Math.max(0, Math.min(100, (100 * used) / size))) : null)

function elapsedMs(earlier, later) {
	if (typeof earlier === 'bigint' && typeof later === 'bigint') return Number(later - earlier) / 1e6
	if (earlier == null || later == null) return null
	return Number(later) - Number(earlier)
}

export async function readNow(home) {
	const text = (path) => readFile(path, 'utf8').catch(() => '')
	const [stat, netDev, memory, fs] = await Promise.all([text('/proc/stat'), text('/proc/net/dev'), memoryUsage().catch(() => null), statfs(home).catch(() => null)])
	return {
		stat,
		netDev,
		memory: memory ? {size: memory.size, used: memory.totalUsed} : null,
		disk: fs ? {used: (fs.blocks - fs.bfree) * fs.bsize, available: fs.bavail * fs.bsize} : null,
	}
}

export function pointFrom(prev, cur, t) {
	const a = prev.cpu
	const b = cur.cpu
	const dTotal = a && b ? b.total - a.total : 0
	const net = ratesFromNetDev(cur.netDev, prev.net, t)
	return {
		t,
		cpu: dTotal > 0 ? pct(dTotal - (b.idle - a.idle), dTotal) : null,
		memPct: cur.memory ? pct(cur.memory.used, cur.memory.size) : null,
		diskPct: cur.disk ? pct(cur.disk.used, cur.disk.used + cur.disk.available) : null,
		netRx: net.rx,
		netTx: net.tx,
	}
}

export function liveFor(points, after, t) {
	const inMinute = (Array.isArray(points) ? points : []).filter((p) => p && p.t > after && p.t <= t)
	const out = {}
	for (const key of LIVE_KEYS) {
		const vals = inMinute.map((p) => p[key]).filter((v) => typeof v === 'number' && Number.isFinite(v))
		out[key] = vals.length ? tenth(vals.reduce((x, y) => x + y, 0) / vals.length) : null
	}
	return out
}

export function averagePoints(points, t) {
	const out = {t}
	for (const key of KEYS) {
		const vals = points.map((p) => p[key]).filter((v) => typeof v === 'number' && Number.isFinite(v))
		const mean = vals.length ? vals.reduce((x, y) => x + y, 0) / vals.length : null
		out[key] = mean == null ? null : key.startsWith('net') ? Math.round(mean) : tenth(mean)
	}
	return out
}

function cleanPoint(p) {
	if (!p || typeof p !== 'object' || Array.isArray(p) || !Number.isFinite(p.t)) return null
	const out = {t: p.t}
	for (const key of KEYS) out[key] = typeof p[key] === 'number' && Number.isFinite(p[key]) && p[key] >= 0 ? p[key] : null
	return out
}

function validHistory(value) {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return false
	if (value.v !== 1) return false
	if (!Array.isArray(value.day) || !Array.isArray(value.week)) return false
	if ('pending' in value && !Array.isArray(value.pending)) return false
	return true
}

export function createDayHistory({dataDir, home, now = Date.now, mono = () => process.hrtime.bigint(), read = () => readNow(home), live = () => [], setIntervalFn = setInterval, clearIntervalFn = clearInterval} = {}) {
	const file = dataDir ? join(dataDir, 'day-history.json') : null
	let day = []
	let week = []
	let pending = []
	let prev = null
	let timer = null
	let damaged = false
	let lastSaveAt = now()
	let retrySave = false
	let stopped = false
	let started = null
	let chain = Promise.resolve()
	let inflight = chain

	function keep(list, tier, t) {
		const oldest = t - tier.stepMs * tier.keep
		return (Array.isArray(list) ? list : [])
			.map(cleanPoint)
			.filter((p) => p && p.t >= oldest && p.t <= t)
			.sort((a, b) => a.t - b.t)
			.slice(-tier.keep)
	}

	function flushPending() {
		if (!pending.length) return
		const bucket = pending
		pending = []
		const point = averagePoints(bucket, bucket[bucket.length - 1].t)
		if (week.length && point.t <= week[week.length - 1].t) return
		week.push(point)
		if (week.length > WEEK.keep) week.splice(0, week.length - WEEK.keep)
	}

	function push(point) {
		if (day.length && point.t <= day[day.length - 1].t) return
		day.push(point)
		if (day.length > DAY.keep) day.splice(0, day.length - DAY.keep)
		pending.push(point)
		if (pending.length < BUCKET) return
		const bucket = pending
		pending = []
		const averaged = averagePoints(bucket, point.t)
		if (week.length && averaged.t <= week[week.length - 1].t) return
		week.push(averaged)
		if (week.length > WEEK.keep) week.splice(0, week.length - WEEK.keep)
	}

	async function takeSample() {
		if (damaged) return
		const raw = await read()
		const t = now()
		const mark = mono()
		const line = String(raw.stat ?? '').split('\n')[0]
		const cur = {...raw, t, mono: mark, cpu: line.startsWith('cpu') ? cpuFromStat(line) : null}
		cur.net = ratesFromNetDev(raw.netDev, null, t).mark
		if (!prev) {
			const open = pending.at(-1)
			if (open && t - open.t > BREAK_MS) flushPending()
			prev = cur
			await persist(t)
			return
		}
		const wallGap = t - prev.t
		if (!(wallGap > 0)) {
			await persist(t)
			return
		}
		const monoGap = elapsedMs(prev.mono, mark)
		const agree = monoGap > 0 && monoGap <= RATE_MAX_MS && wallGap <= RATE_MAX_MS && Math.abs(wallGap - monoGap) <= CLOCK_SKEW_MS
		if (agree) {
			let seen = []
			try {
				seen = live()
			} catch {
			}
			push({...pointFrom(prev, cur, t), ...liveFor(seen, prev.t, t)})
			prev = cur
		} else {
			if (wallGap > BREAK_MS || monoGap > BREAK_MS) flushPending()
			prev = cur
		}
		await persist(t)
	}

	function sample() {
		const run = chain.then(() => takeSample())
		chain = run.then(
			() => {},
			() => {},
		)
		inflight = chain
		return run
	}

	async function save() {
		if (!file || damaged) return
		await writeAtomic(file, () => JSON.stringify({v: 1, day, week, pending}), {mode: 0o600})
		lastSaveAt = now()
		retrySave = false
	}

	async function persist(t) {
		if (damaged || !file) return
		if (!retrySave && t - lastSaveAt < SAVE_EVERY_MS) return
		try {
			await save()
		} catch {
			retrySave = true
		}
	}

	async function load() {
		if (!file) return
		let res
		try {
			res = await readJsonState(file, {validate: validHistory})
		} catch {
			damaged = true
			day = []
			week = []
			pending = []
			return
		}
		if (res.status === 'missing') return
		if (res.damaged || res.status !== 'ok') {
			damaged = true
			day = []
			week = []
			pending = []
			return
		}
		const t = now()
		day = keep(res.value.day, DAY, t)
		week = keep(res.value.week, WEEK, t)
		pending = keep(res.value.pending, WEEK, t)
	}

	function points(range) {
		const tier = range === '7d' ? WEEK : DAY
		const cutoff = now() - tier.stepMs * tier.keep
		return (range === '7d' ? week : day).filter((p) => p.t >= cutoff)
	}

	async function start() {
		if (started) return started
		started = (async () => {
			await load()
			if (stopped || damaged) return
			await sample().catch(() => {})
			if (stopped) return
			timer = setIntervalFn(() => {
				if (stopped) return
				inflight = sample().catch(() => {})
			}, DAY.stepMs)
			timer?.unref?.()
		})()
		return started
	}

	async function stop() {
		stopped = true
		if (timer != null) clearIntervalFn(timer)
		timer = null
		await started?.catch(() => {})
		await inflight?.catch(() => {})
		await save().catch(() => {})
	}

	return {start, stop, sample, save, load, points}
}
