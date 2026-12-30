import {mkdir, readdir, readFile, rename, rm, writeFile} from 'node:fs/promises'
import {join} from 'node:path'

// Tiny's launcher (omarchy-tiny-launcher, Super+Space) lists the desktop entries it finds each time it
// opens. While this server runs Tiny, its pages, apps, machines and computers are kept there as entries,
// in a folder of their own. Each one only opens its page: `modc open KIND ID`.
const PAGES = [
	['home', 'MODC Home', 'dashboard overview'],
	['apps', 'MODC Apps', 'installed services docker'],
	['machines', 'MODC Machines', 'vm vms virtual containers lxc computers'],
	['files', 'MODC Files', 'nas shares storage'],
	['store', 'MODC App Store', 'install app'],
	['system', 'MODC System', 'cpu memory disks storage monitor'],
	['settings', 'MODC Settings', 'backups network nodes'],
]
const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/

// One line of plain text: the launcher reads values as they are, so nothing in a name may start a new key.
const plain = (value) =>
	String(value ?? '')
		.replace(/[\p{C}\p{Zl}\p{Zp}\\]+/gu, ' ')
		.trim()
		.slice(0, 80)
const execArg = (value) => `"${value.replace(/["`$\\]/g, '\\$&').replaceAll('\\', '\\\\').replaceAll('%', '%%')}"`

export function launcherEntry({modc, args, name, about, keywords, icon}) {
	return `[Desktop Entry]
Type=Application
Name=${plain(name)}
GenericName=${plain(about)}
Keywords=modc;homelab;${plain(keywords).split(/[\s;]+/).filter(Boolean).map((k) => `${k};`).join('')}
Exec=${[execArg(modc), 'open', ...args].join(' ')}
Icon=${icon}
Terminal=false
Categories=System;
`
}

export function createTinyLauncher({dir, modc, tiny, lists, everyMs = 5 * 60_000, soonMs = 15_000, log = console.error}) {
	let running = false
	let busy = null
	let timer = null
	let soonTimer = null
	let closed = false
	let active = false
	const STOPPED = Symbol('stopped')
	const waiters = new Set()
	const untilStop = (work) => new Promise((resolve, reject) => {
		let settled = false
		const finish = (done, value) => {
			if (settled) return
			settled = true
			waiters.delete(stop)
			done(value)
		}
		const stop = () => finish(resolve, STOPPED)
		waiters.add(stop)
		Promise.resolve(work).then(
			(value) => finish(resolve, value),
			(error) => finish(reject, error),
		)
	})

	const KINDS = {
		app: {list: lists.apps, about: 'App on this server', keywords: 'app', icon: 'application-x-executable', label: (x) => x.name || x.id},
		vm: {list: lists.vms, about: 'Virtual machine', keywords: 'vm machine', icon: 'computer', label: (x) => `${x.name || x.id} (VM)`},
		container: {
			list: lists.containers,
			about: 'LXC container',
			keywords: 'lxc container machine',
			icon: 'computer',
			id: (x) => (x.hostId && x.hostId !== 'server' ? `${x.hostId}:${x.name}` : x.name),
			label: (x) => `${x.name} (container)`,
		},
		// A guest that also has the connector is already here as its VM or container.
		computer: {list: async () => (await lists.computers()).filter((x) => !x.guestOf && !x.containerOf), about: 'Joined computer', keywords: 'computer machine', icon: 'computer', label: (x) => `${x.name || x.id} (computer)`},
	}

	async function wanted() {
		const files = new Map()
		const unknown = new Set()
		for (const [page, name, keywords] of PAGES) files.set(`page-${page}.desktop`, launcherEntry({modc, args: [page], name, about: 'My Own Data Center', keywords, icon: 'network-server'}))
		for (const [kind, k] of Object.entries(KINDS)) {
			let rows
			try {
				rows = await untilStop(k.list())
				if (rows === STOPPED) return {files, unknown, stopped: true}
				if (!Array.isArray(rows)) throw new Error('no list')
			} catch (e) {
				log(`[omarchyd] Tiny launcher: couldn’t list each ${kind}, so its entries stay as they are`, e?.message ?? e)
				unknown.add(kind)
				continue
			}
			for (const row of rows) {
				const id = String((k.id ?? ((x) => x.id))(row) ?? '')
				if (!ID.test(id)) continue
				files.set(`${kind}-${id.replaceAll(':', '.')}.desktop`, launcherEntry({modc, args: [kind, id], name: k.label(row), about: k.about, keywords: k.keywords, icon: k.icon}))
			}
		}
		return {files, unknown}
	}

	async function clear() {
		await rm(dir, {recursive: true, force: true})
	}

	async function write() {
		const status = await untilStop(tiny.status())
		if (closed || status === STOPPED) return
		if (!status?.available) return
		running = !!status.running
		if (!running) return clear()
		const listed = await wanted()
		if (closed || listed.stopped) return
		const {files, unknown} = listed
		if (closed) return clear()
		await mkdir(dir, {recursive: true})
		for (const name of await readdir(dir)) {
			if (files.has(name) || unknown.has(name.split('-')[0])) continue
			await rm(join(dir, name), {force: true, recursive: true})
		}
		for (const [name, text] of files) {
			if (closed) return clear()
			const path = join(dir, name)
			if ((await readFile(path, 'utf8').catch(() => null)) === text) continue
			// Dotfiles are skipped by the launcher, so it never reads half an entry.
			const next = join(dir, `.${name}.new`)
			await writeFile(next, text, {mode: 0o644})
			await rename(next, path)
		}
		if (closed) return clear()
	}

	const sync = () => {
		if (closed) return busy ?? Promise.resolve()
		active = true
		return (busy ??= write().catch((e) => log('[omarchyd] Tiny launcher', e?.message ?? e)).finally(() => (busy = null)))
	}
	return {
		sync,
		// After something changed. Reading the lists makes joined computers report more often for a while,
		// so many changes in a row share one read.
		soon() {
			if (!running || closed) return
			clearTimeout(soonTimer)
			soonTimer = setTimeout(sync, soonMs)
			soonTimer.unref?.()
		},
		start() {
			active = true
			sync()
			timer = setInterval(sync, everyMs)
			timer.unref?.()
		},
		async close() {
			closed = true
			clearInterval(timer)
			clearTimeout(soonTimer)
			timer = null
			soonTimer = null
			for (const stop of [...waiters]) stop()
			await tiny.stop?.()
			for (const stop of [...waiters]) stop()
			await busy
			if (active) await clear()
		},
	}
}
