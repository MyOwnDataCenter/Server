import {readJsonState, writeAtomic} from '../atomic.mjs'
import {RpcError} from '../rpc.mjs'

const KINDS = new Set(['server', 'joined', 'nas'])

function text(value) {
	const out = String(value ?? '').trim()
	return out || ''
}

export function createScratch({file, secretsFile}) {
	let saved = {kind: 'none'}
	let password = ''

	async function load() {
		const read = await readJsonState(file, {label: 'resource scratch'})
		if (read.status === 'ok' && read.value && typeof read.value === 'object') saved = read.value.kind ? read.value : {kind: 'none'}
		const secret = await readJsonState(secretsFile, {label: 'resource scratch secret'})
		password = secret.status === 'ok' && typeof secret.value?.password === 'string' ? secret.value.password : ''
		return get()
	}

	function get() {
		if (!saved || saved.kind === 'none' || !saved.kind) return {kind: 'none'}
		const out = {kind: saved.kind}
		if (saved.path) out.path = saved.path
		if (saved.computerId) out.computerId = saved.computerId
		if (saved.host) out.host = saved.host
		if (saved.share) out.share = saved.share
		if (saved.folder) out.folder = saved.folder
		if (saved.username) out.username = saved.username
		return out
	}

	async function set(input = {}) {
		const kind = text(input.kind)
		if (kind === 's3' || kind === 'gdrive') throw new RpcError('BAD_REQUEST', 'Scratch can’t use S3 or Google Drive.')
		if (!KINDS.has(kind)) throw new RpcError('BAD_REQUEST', 'Choose this server, a joined computer, or a NAS share for scratch.')
		const next = {kind}
		if (kind === 'server') {
			next.path = text(input.path)
			if (!next.path.startsWith('/')) throw new RpcError('BAD_REQUEST', 'Choose a folder on this server for scratch.')
		} else if (kind === 'joined') {
			next.computerId = text(input.computerId)
			next.path = text(input.path)
			next.path = next.path.replace(/\/+$/, '') || '/'
			if (!next.computerId || !next.path.startsWith('/') || next.path === '/' || next.path.split('/').some((part) => part === '.' || part === '..')) throw new RpcError('BAD_REQUEST', 'Choose a joined computer and a folder on it for scratch.')
		} else {
			next.host = text(input.host)
			next.share = text(input.share)
			next.folder = text(input.folder)
			next.username = text(input.username)
			if (!next.host || !next.share || !next.username) throw new RpcError('BAD_REQUEST', 'Enter the NAS name, share, and username for scratch.')
			if (text(input.password)) password = text(input.password)
			if (!password) throw new RpcError('BAD_REQUEST', 'Enter the NAS password for scratch.')
			await writeAtomic(secretsFile, `${JSON.stringify({password}, null, 2)}\n`)
		}
		saved = next
		await writeAtomic(file, `${JSON.stringify(saved, null, 2)}\n`)
		return get()
	}

	async function clear() {
		saved = {kind: 'none'}
		password = ''
		await writeAtomic(file, `${JSON.stringify(saved, null, 2)}\n`)
		await writeAtomic(secretsFile, `${JSON.stringify({}, null, 2)}\n`)
		return get()
	}

	function secret() {
		return password
	}

	return {load, get, set, clear, secret}
}
