// Network boot: netboot.xyz's "try it live" images, kept on this server after their first download.
//
// netboot.xyz's live menus fetch their files from ${live_endpoint}/<project>/releases/download/<tag>/<file>,
// with live_endpoint https://github.com/netbootxyz. This server's menu points live_endpoint at
// http://<this server>:<port>/nbx instead, and this answers there:
//  - a file kept here is sent from disk;
//  - otherwise it is fetched from github.com/netbootxyz and sent on as it arrives, and kept when it
//    arrived whole and matched its length (the download goes on if the computer stops listening);
//  - a path of another shape is sent on to GitHub (a redirect), so a menu this doesn't know still works.
// Only github.com/netbootxyz is ever asked: no other site, and nothing outside the kept folder.
import {createReadStream, createWriteStream} from 'node:fs'
import {mkdir, readdir, rename, rm, stat, statfs, utimes} from 'node:fs/promises'
import {join} from 'node:path'
import {Readable} from 'node:stream'

export const UPSTREAM = 'https://github.com/netbootxyz'
const PART = /^[A-Za-z0-9_+-][A-Za-z0-9_.+-]{0,199}$/
/** /nbx/<project>/releases/download/<tag>/<file> → its parts, or null. */
export function keptPath(url) {
	const m = /^\/nbx\/([^/?#]+)\/releases\/download\/([^/?#]+)\/([^/?#]+)$/.exec(String(url ?? ''))
	if (!m) return null
	const [, project, tag, file] = m
	if (![project, tag, file].every((p) => PART.test(p))) return null
	return {project, tag, file, upstream: `${UPSTREAM}/${project}/releases/download/${tag}/${file}`}
}
/** Any other /nbx/ path that is plain enough to hand on to GitHub. */
export function passOn(url) {
	const m = /^\/nbx\/([A-Za-z0-9_.+/-]{1,400})$/.exec(String(url ?? ''))
	if (!m || m[1].split('/').some((p) => !PART.test(p))) return null
	return `${UPSTREAM}/${m[1]}`
}

export function createKept({dir, fetchImpl = fetch, maxBytes = 64 * 1024 ** 3, spareBytes = 10 * 1024 ** 3, log = () => {}, now = () => Date.now()}) {
	const busy = new Map() // name → the download that will keep it
	const fileOf = (k) => join(dir, k.project, k.tag, k.file)

	async function list() {
		const out = []
		for (const project of await readdir(dir).catch(() => [])) {
			for (const tag of await readdir(join(dir, project)).catch(() => [])) {
				for (const file of await readdir(join(dir, project, tag)).catch(() => [])) {
					if (file.endsWith('.part')) continue
					const st = await stat(join(dir, project, tag, file)).catch(() => null)
					if (st?.isFile()) out.push({project, tag, file, bytes: st.size, used: st.mtimeMs})
				}
			}
		}
		return out
	}
	async function status() {
		const files = await list()
		return {files: files.length, bytes: files.reduce((n, f) => n + f.bytes, 0), downloading: busy.size}
	}
	async function clear() {
		await rm(dir, {recursive: true, force: true})
		return status()
	}
	// Oldest-used first, until what's kept fits.
	async function trim() {
		const files = (await list()).sort((a, b) => a.used - b.used)
		let total = files.reduce((n, f) => n + f.bytes, 0)
		for (const f of files) {
			if (total <= maxBytes) break
			await rm(join(dir, f.project, f.tag, f.file), {force: true})
			total -= f.bytes
			log(`[netboot] made room: removed ${f.project}/${f.file}`)
		}
	}

	function sendFile(req, res, file, size) {
		res.writeHead(200, {'content-type': 'application/octet-stream', 'content-length': size, 'cache-control': 'no-store'})
		if (req.method === 'HEAD') return void res.end()
		createReadStream(file).on('error', () => res.destroy()).pipe(res)
	}

	/** Answer a request under /nbx/. Returns false when the URL isn't one of ours. */
	async function handle(req, res) {
		const url = String(req.url ?? '')
		if (!url.startsWith('/nbx/')) return false
		if (req.method !== 'GET' && req.method !== 'HEAD') return void res.writeHead(405).end(), true
		const k = keptPath(url)
		if (!k) {
			const to = passOn(url)
			if (!to) return void res.writeHead(404).end(), true
			res.writeHead(302, {location: to, 'cache-control': 'no-store'}).end()
			return true
		}
		const file = fileOf(k)
		const st = await stat(file).catch(() => null)
		if (st?.isFile()) {
			const t = new Date(now())
			await utimes(file, t, t).catch(() => {})
			sendFile(req, res, file, st.size)
			return true
		}
		// Being kept already: this one goes straight to GitHub.
		if (busy.has(file) || req.method === 'HEAD') {
			res.writeHead(302, {location: k.upstream, 'cache-control': 'no-store'}).end()
			return true
		}
		let up
		try {
			up = await fetchImpl(k.upstream, {redirect: 'follow', signal: AbortSignal.timeout(60_000)})
		} catch (e) {
			log(`[netboot] ${k.project}/${k.file}: ${e?.message ?? e}`)
			return void res.writeHead(502).end(), true
		}
		if (!up.ok || !up.body) return void res.writeHead(up.status === 404 ? 404 : 502).end(), true
		const length = Number(up.headers.get('content-length')) || 0
		await mkdir(dir, {recursive: true, mode: 0o755}).catch(() => {})
		const free = await statfs(dir).then((s) => s.bavail * s.bsize).catch(() => 0)
		const keep = length > 0 && length <= maxBytes && free - length > spareBytes
		res.writeHead(200, {'content-type': 'application/octet-stream', ...(length ? {'content-length': length} : {}), 'cache-control': 'no-store'})
		const body = Readable.fromWeb(up.body)
		if (!keep) {
			body.on('error', () => res.destroy()).pipe(res)
			return true
		}
		await mkdir(join(dir, k.project, k.tag), {recursive: true, mode: 0o755})
		const part = `${file}.part`
		const out = createWriteStream(part, {mode: 0o644})
		let got = 0
		let listening = true
		let writing = true // false once the copy here can't be finished; the computer still gets it all
		let waitOut = false
		let waitRes = false
		const resume = () => !waitOut && !waitRes && body.resume()
		const done = new Promise((resolve) => {
			out.on('error', (e) => {
				if (writing) log(`[netboot] keeping ${k.project}/${k.file}: ${e?.message ?? e}`)
				writing = false
				waitOut = false
				resume()
			})
			body.on('data', (chunk) => {
				got += chunk.length
				if (writing && !out.write(chunk)) (waitOut = true), body.pause()
				if (listening && !res.write(chunk)) (waitRes = true), body.pause()
			})
			out.on('drain', () => ((waitOut = false), resume()))
			res.on('drain', () => ((waitRes = false), resume()))
			// A computer that stops listening doesn't stop the copy kept here.
			res.on('close', () => {
				listening = false
				waitRes = false
				if (!writing) body.destroy()
				resume()
			})
			body.on('end', () => {
				if (listening) res.end()
				if (writing) out.end(() => resolve(writing))
				else resolve(false)
			})
			body.on('error', (e) => {
				log(`[netboot] ${k.project}/${k.file}: ${e?.message ?? e}`)
				if (listening) res.destroy()
				writing = false
				out.destroy()
				resolve(false)
			})
		})
		const job = done
			.then(async (whole) => {
				if (whole && got === length) {
					await rename(part, file)
					log(`[netboot] kept ${k.project}/${k.file} (${Math.round(length / 1e6)} MB)`)
					await trim()
				} else await rm(part, {force: true})
			})
			.catch(async (e) => {
				log(`[netboot] ${k.project}/${k.file}: ${e?.message ?? e}`)
				await rm(part, {force: true}).catch(() => {})
			})
			.finally(() => busy.delete(file))
		busy.set(file, job)
		return true
	}

	return {handle, status, clear, settled: () => Promise.all([...busy.values()])}
}
