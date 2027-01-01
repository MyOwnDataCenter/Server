import {writeAtomic} from './atomic.mjs'
import {virtualInterface} from './system.mjs'
import {movedGithubUrl} from './moved.mjs'
import {execFile} from 'node:child_process'
import {createHash, createHmac, randomBytes, timingSafeEqual} from 'node:crypto'
import {constants, lstatSync, readlinkSync, realpathSync} from 'node:fs'
import {access, chmod, copyFile, cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, rmdir, stat, symlink, writeFile} from 'node:fs/promises'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import os from 'node:os'
import {dirname, join, resolve, sep} from 'node:path'
import {fileURLToPath} from 'node:url'
import tls from 'node:tls'
import YAML from 'yaml'
import {prepareRuntipiStore} from './runtipi-store.mjs'
import {parseStoreAuth, redactStoreSecrets, storeAuthFromRecord, storeDownloadError, storeGitEnv, writeAskpass} from './store-git-auth.mjs'

import {createKeyedLock} from './locks.mjs'
import {RpcError, handleRpc, sendError} from './rpc.mjs'
import {installClaims} from './resource/claims.mjs'
import {SYSTEM_PERMISSIONS} from './system-apps.mjs'
import {appSessionCookie, deploymentHttps} from './cookies.mjs'
import {dualProtocolServer, tlsContext, wantsUpgrade} from './tls.mjs'
import {linkProxy} from './proxy-link.mjs'
import {noteAppRequest} from './app-requests.mjs'
import {appMoveId, archiveOwnerMode, composeFacts, envForArchive, loopbackPort, outsideBinds, packOwnedArchive, readChunk, relayFile, unpackArchive, writeChunk} from './appMove.mjs'
import {previewStorage} from './moveWalk.mjs'
import {applyMovedApp, archiveMembers, copyFolderInto, deviceReport, folderRead, lentEnvNames, packFolderArchive, probePlace, storagePlan, storageQueries, unpackFolderArchive} from './moveReady.mjs'
import {listHostUsb} from './usb.mjs'
import {serverRuntimeCommandFor} from './runtimeTask.mjs'
import {installTargetId} from './install-target.mjs'
import {usbComposeOverlay} from './usb.mjs'
import {buildAppRedirectUris, buildOidcCaBundle, oidcComposeOverlay, oidcSummaryForStore, oidcVarsFor, parseManifestOidc, resolveAppOidcSpec} from './app-oidc.mjs'
import {stoppedMessage} from './exec-error.mjs'
import {ethernetLanLink, guestHostnameAllowed, lanIdentityWanted, macvlanName} from './guest-lan.mjs'

export const APP_COOKIE = 'OMARCHY_APP_SESSION'
export const OWN_COOKIE = /^(omarchy_server_|OMARCHY_)/i
const STORE_FILES = ['omarchy-app-store.yml', 'umbrel-app-store.yml']
const APP_FILES = ['omarchy-app.yml', 'umbrel-app.yml']
const COMPOSE_FILES = ['omarchy-compose.yml', 'docker-compose.yml']
const APP_ID = /^[a-z0-9][a-z0-9-]{0,63}$/
const RESERVED = (p) => p === 7780 || p === 2021 || (p >= 40_000 && p <= 49_999)
function portRefusal(name, port) {
	if (port < 1024) return `${name} uses port ${port}. Apps need a port of 1024 or higher`
	if (port > 65535) return `${name} lists port ${port}, which is not a valid port`
	if (RESERVED(port)) return `${name} wants port ${port}, which this server keeps for itself`
	return null
}
function bumpPort(start, avoid) {
	let p = start
	for (let i = 0; i < 65535; i++) {
		if (p >= 1 && p <= 65535 && !avoid.has(p)) return p
		p = p >= 65535 ? 1 : p + 1
	}
	return null
}
function nextHostPort(start, avoid) {
	let p = start
	for (let i = 0; i < 65535; i++) {
		p = p >= 65535 ? 1024 : p + 1
		if (p >= 1024 && !RESERVED(p) && !avoid.has(p)) return p
		if (p === start) break
	}
	return null
}
const SESSION_DAYS = 30
export const DEFAULT_STORES = [{url: 'https://github.com/MyOwnDataCenter/app-store'}]
export const isGithubAppStore = (url) => /github\.com\/(?:myowndatacenter|touchworkstation)\/app-store(\.git)?$/i.test(String(url ?? '').replace(/\/+$/, ''))
const GALLERIES = {}
const PROVIDED = new Set(['APP_DATA_DIR', 'APP_DATA_ROOT', 'APP_ID', 'APP_DOMAIN', 'APP_VERSION', 'APP_PROXY_PORT', 'APP_HIDDEN_SERVICE', 'GATEWAY_IP', 'DEVICE_HOSTNAME', 'DEVICE_DOMAIN_NAME', 'APP_PASSWORD', 'APP_SEED', 'APP_SEED_32', 'UMBREL_ROOT', 'DOCKER_HOST', 'TZ', 'NETWORK_IP', 'TOR_PROXY_IP', 'TOR_PROXY_PORT', 'TOR_DATA_DIR', 'TOR_PASSWORD', 'SERVER_IP', 'HOME', 'DOWNLOADS_DIR', 'VIDEOS_DIR', 'MUSIC_DIR', 'PICTURES_DIR', 'DOCUMENTS_DIR', 'PUID', 'PGID', 'DOCKER_SOCKET', 'APP_GATEWAY_KEY'])
export const SHARED_NETWORK = 'omarchy_main_network'
const USER_DIRS = {DOWNLOADS_DIR: 'Downloads', VIDEOS_DIR: 'Videos', MUSIC_DIR: 'Music', PICTURES_DIR: 'Pictures', DOCUMENTS_DIR: 'Documents'}
const LIBRARY_FOLDERS = Object.entries(USER_DIRS).map(([variable, name]) => [variable, name, `${name.toLowerCase()}_dir`])
const librarySpec = (id) => LIBRARY_FOLDERS.find((row) => row[2] === id) ?? null
export function libraryFoldersIn(text) {
	const used = composeValueText(String(text ?? ''))
	return LIBRARY_FOLDERS
		.filter(([variable]) => new RegExp(`\\$\\{${variable}(?=[:}])`).test(used))
		.map(([variable, name, id]) => ({id, variable, label: name, suggest: name}))
}
export function userDirEnv(home, chosen = {}) {
	return Object.fromEntries(Object.entries(USER_DIRS).map(([k, d]) => {
		const over = typeof chosen?.[k] === 'string' ? chosen[k].replace(/\/+$/, '') : ''
		return [k, over.startsWith('/') ? over : join(home, d)]
	}))
}
export function resolveLibraryEnv(home, appDir, libraries = {}) {
	const chosen = {}
	const off = []
	for (const [variable, value] of Object.entries(libraries ?? {})) {
		if (value === 'off') off.push(variable)
		else if (value === 'inside') chosen[variable] = join(appDir, 'library', variable.toLowerCase())
		else if (typeof value === 'string') chosen[variable] = value
	}
	const env = userDirEnv(home, chosen)
	for (const variable of off) delete env[variable]
	return env
}
export function resolvedLibraries(home, appDir, libraries) {
	if (!libraries || typeof libraries !== 'object' || Array.isArray(libraries)) return {}
	const env = resolveLibraryEnv(home, appDir, libraries)
	return Object.fromEntries(Object.keys(libraries).filter((k) => typeof env[k] === 'string').map((k) => [k, env[k]]))
}
const BRIDGE_ADDR = /^(10\.88\.|10\.89\.|172\.17\.)/
const COMPOSE_MAX = 200_000
export function importComposePlan(text, {name, webService = null, webPort = null} = {}) {
	const bad = (msg) => Object.assign(new Error(msg), {code: 'BAD_REQUEST'})
	const title = String(name ?? '').trim().replace(/\s+/g, ' ').slice(0, 80)
	if (!title) throw bad('Give the app a name')
	const id = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'app'
	if (!APP_ID.test(id)) throw bad('Use a name with letters or numbers')
	const raw = String(text ?? '')
	if (!raw.trim()) throw bad('Paste a Docker Compose file, or choose one')
	if (raw.length > COMPOSE_MAX || raw.includes('\0')) throw bad('That file is too large to be a Compose file')
	let doc
	try {
		doc = YAML.parse(raw, {maxAliasCount: 50})
	} catch (e) {
		throw bad(`That isn’t valid YAML (${String(e?.message ?? e).split('\n')[0].slice(0, 160)})`)
	}
	const services = doc?.services
	if (!services || typeof services !== 'object' || Array.isArray(services) || !Object.keys(services).length) throw bad('There are no services in it. A Compose file lists them under services:')
	for (const [svcName, svc] of Object.entries(services)) {
		if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(svcName)) throw bad(`The service name “${svcName.slice(0, 40)}” can’t be used`)
		if (!svc || typeof svc !== 'object' || Array.isArray(svc)) throw bad(`${svcName} isn’t a service`)
		if (svc.build) throw bad(`${svcName} is built from source (build:). Import uses ready-made images only: give it an image: instead`)
		if (typeof svc.image !== 'string' || !svc.image.trim()) throw bad(`${svcName} has no image:`)
		if (svc.env_file) throw bad(`${svcName} reads settings from a separate file (env_file:). Put them under environment: instead`)
		if (svc.extends) throw bad(`${svcName} uses extends:, which import doesn’t support`)
		if (Array.isArray(svc.volumes)) {
			svc.volumes = svc.volumes.map((v) => {
				if (typeof v === 'string') {
					const m = /^(\.\.?\/[^:]*|\.)(:.*)$/.exec(v)
					if (!m) return v
					if (m[1].startsWith('..')) throw bad(`${svcName} uses a folder outside its own (${m[1]})`)
					return `\${APP_DATA_DIR}/data/${m[1].replace(/^\.\/?/, '')}${m[2]}`.replace('/data/:', '/data:')
				}
				if (v && typeof v === 'object' && v.type === 'bind' && typeof v.source === 'string' && /^\.\.?(\/|$)/.test(v.source)) {
					if (v.source.startsWith('..')) throw bad(`${svcName} uses a folder outside its own (${v.source})`)
					return {...v, source: `\${APP_DATA_DIR}/data/${v.source.replace(/^\.\/?/, '')}`.replace(/\/$/, '')}
				}
				return v
			})
		}
	}
	const portsOf = (svc) => (Array.isArray(svc?.ports) ? svc.ports : [])
	const split = (p) => {
		if (p && typeof p === 'object') return {host: Number(p.published) || null, container: Number(p.target) || null}
		const parts = String(p).split('/')[0].split(':')
		const container = Number(parts.at(-1))
		const host = parts.length > 1 ? Number(parts.at(-2)) : null
		return {host: Number.isInteger(host) ? host : null, container: Number.isInteger(container) ? container : null}
	}
	let web = null
	if (webService) {
		if (!services[webService]) throw bad(`There’s no service called ${String(webService).slice(0, 40)}`)
		const first = portsOf(services[webService]).map(split).find((x) => x.container)
		const container = webPort ? Number(webPort) : first?.container
		if (!Number.isInteger(container) || container < 1 || container > 65535) throw bad(`Which port does ${webService}’s web page use inside the container?`)
		web = {service: webService, port: container, host: first?.host ?? null}
	} else {
		for (const [svcName, svc] of Object.entries(services)) {
			const first = portsOf(svc).map(split).find((x) => x.container)
			if (first) {
				web = {service: svcName, port: webPort ? Number(webPort) : first.container, host: first.host}
				break
			}
		}
	}
	const listing = {
		manifestVersion: 1,
		id,
		name: title,
		tagline: 'Imported from a Docker Compose file',
		category: 'utilities',
		version: 'imported',
		...(web ? {web: {service: web.service, port: web.port}} : {}),
		developer: 'Imported',
		description: `${title}, imported from a Docker Compose file on this server.`,
	}
	return {id, name: title, listing, compose: {...doc, services}, preferredPort: web?.host ?? web?.port ?? null}
}

export function pickServerIp(ifaces) {
	for (const [name, addrs] of Object.entries(ifaces ?? {})) {
		if (virtualInterface.test(name)) continue
		for (const i of addrs ?? []) {
			if (!i || (i.family !== 'IPv4' && i.family !== 4) || i.internal) continue
			if (BRIDGE_ADDR.test(i.address)) continue
			return i.address
		}
	}
	return '127.0.0.1'
}
const serverIp = () => pickServerIp(os.networkInterfaces())
const SHARED_SUBNET = '10.21.0.0/16'
const SHARED_GATEWAY = '10.21.0.1'
const TOR_PROXY_IP = '10.21.21.11'
const TOR_PROXY_PORT = '9050'
const TOR_PASSWORD = 'moneyprintergobrrr'
const APP_UID = 1000

export function storeSource(url) {
	const pr = /^(https:\/\/github\.com\/[\w.-]+\/[\w.-]+)\/pull\/(\d{1,7})$/i.exec(url)
	if (pr) return {remote: pr[1], ref: `pull/${pr[2]}/head`, label: `pull request #${pr[2]}`, slug: `pr-${pr[2]}`}
	const tree = /^(https:\/\/github\.com\/[\w.-]+\/[\w.-]+)\/tree\/([\w.\-/]{1,120})$/i.exec(url)
	if (tree && !tree[2].startsWith('-') && !tree[2].includes('..') && !tree[2].endsWith('/') && !tree[2].endsWith('.lock'))
		return {remote: tree[1], ref: `refs/heads/${tree[2]}`, label: `branch ${tree[2]}`, slug: `branch-${tree[2].replace(/[^\w-]+/g, '-')}`}
	return {remote: url, ref: 'HEAD'}
}

const BUILTIN_STORE = 'builtin:omarchy-server'
const IMPORTED_STORE = 'local:imported'
const COMPOSE_STORE = 'local:compose'
const PUBLISHED_STORE = 'local:published'
const PUBLISH_CLI = fileURLToPath(new URL('./omarchy-publish', import.meta.url))
const API_PROXY = fileURLToPath(new URL('./api-proxy', import.meta.url))
const BIND_SHIM = fileURLToPath(new URL('./bind-localhost.c', import.meta.url))
const PUBLISH_RPC = new Set(['/trpc/apps.publish', '/trpc/apps.unpublish'])
const IMAGE_REF = /^[a-z0-9][a-z0-9._/-]{0,200}(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,40})?$/
const OMARCHY_SETUP = fileURLToPath(new URL('./omarchy-setup.sh', import.meta.url))
const runtimeContainerfile = ({webPort, apiPort, childPort, assets}) => `FROM docker.io/archlinux:base
COPY omarchy-setup.sh /tmp/omarchy-setup.sh
RUN sh /tmp/omarchy-setup.sh && rm /tmp/omarchy-setup.sh
COPY app /usr/local/bin/app
COPY api-proxy /usr/local/bin/api-proxy
COPY bind-localhost.c /tmp/bind-localhost.c
${assets ? 'COPY static /opt/app/static\n' : ''}RUN gcc -shared -fPIC -Os -o /usr/local/lib/omarchy-bind-localhost.so /tmp/bind-localhost.c -ldl \\
 && rm /tmp/bind-localhost.c \\
 && chmod 755 /usr/local/bin/app /usr/local/bin/api-proxy \\
 && pacman -R --noconfirm gcc \\
 && rm -rf /var/cache/pacman/pkg/*
ENV WEB_PORT=${webPort} API_PORT=${apiPort} CHILD_PORT=${childPort} OMARCHY_APP_CWD=/opt/app
WORKDIR /opt/app
ENTRYPOINT ["/usr/local/bin/api-proxy"]
`

export const PERMISSIONS = {
	containers: {label: 'Control your containers', detail: 'It can start, stop, create and delete every container you run (and see their settings and data). Container managers need this.'},
	'low-ports': {label: 'Use network ports below 1024', detail: 'It listens on system ports such as 53 (DNS), 80 or 443. To allow it, this server lets programs running as you use ports from that number up, for the whole server, and keeps that after this app is removed.'},
	devices: {label: 'Use hardware devices', detail: 'It gets direct access to devices plugged into your server, such as USB sticks or video cards.'},
	network: {label: 'Change networking inside its container', detail: 'It can create network interfaces, routes and firewall rules inside its own container (VPNs need this). It can’t change your server’s own network.'},
	privileged: {label: 'Run with every container permission', detail: 'It runs with all permissions inside its container. Containers here run as you, not as root, so it still can’t become root on your server.'},
	'host-network': {label: 'Share the server’s own network', detail: 'It uses the server’s network directly instead of its own: it can reach services that listen only on this server, and other devices see it as the server. Home Assistant and similar apps need this to find devices.'},
	'host-files': {label: 'Read and change folders on the server', detail: 'It can read and change these folders on your server, with your rights (containers here run as you).'},
	publish: {label: 'Publish apps on this server', detail: 'It can add, update, and remove apps it publishes here. It cannot control your other containers, and it cannot change the rest of the server.'},
	system: {label: 'Reach into the server’s system', detail: 'It can see or talk to parts of the server outside its container (other programs, system services or kernel features). Monitoring tools and smart-home hubs sometimes need this.'},
	...SYSTEM_PERMISSIONS,
}
const OWNER_ONLY_GRANTS = new Set(['privileged', 'devices', 'containers', 'host-network', 'host-files', 'system'])
const under = (p, base) => Boolean(base) && (p === base || p.startsWith(`${base}/`))
const CLOCK_FILES = ['/etc/localtime', '/etc/timezone']
function homeBases(home) {
	if (typeof home !== 'string' || !home.startsWith('/')) return []
	const base = resolve(home).replace(/\/+$/, '')
	const bases = [base]
	try {
		const real = realpathSync(base)
		if (real && real !== base) bases.push(real)
	} catch {
	}
	return bases
}
export function refusedMount(path, home) {
	const bases = homeBases(home)
	if (path === '/' || bases.includes(path) || path === '/home' || under(path, '/root') || under(path, '/boot') || under(path, '/proc') || under(path, '/run/user') || under(path, '/var/lib') || under(path, '/usr') || under(path, '/bin') || under(path, '/sbin')) return true
	if (under(path, '/etc') && !CLOCK_FILES.includes(path)) return true
	if (bases.some((b) => path.startsWith(`${b}/.`))) return true
	if (/^\/home\/[^/]+$/.test(path) || (path.startsWith('/home/') && bases.length && !bases.some((b) => under(path, b)))) return true
	return false
}
const SOCKET = /(?:^|\/)(?:docker|podman)\.sock$|\$\{?DOCKER_SOCKET/
const SYSTEM_PATH = /^\/run\/(dbus|systemd|udev)(\/|$)|^\/var\/run\/dbus(\/|$)|^\/(sys|lib\/modules|usr\/lib\/modules)(\/|$)/
function realpathExisting(path, seen) {
	if (!path || path.includes('\0') || !path.startsWith('/')) return path
	seen ??= new Set()
	if (seen.has(path) || seen.size > 32) return path
	seen.add(path)
	let st
	try {
		st = lstatSync(path)
	} catch {
		st = null
	}
	if (st?.isSymbolicLink()) {
		let dest = ''
		try {
			dest = readlinkSync(path)
		} catch {
			return path
		}
		const abs = dest.startsWith('/') ? dest : resolve(dirname(path), dest)
		return realpathExisting(resolve(abs), seen)
	}
	if (st) {
		try {
			return realpathSync(path)
		} catch {
			return path
		}
	}
	const parent = dirname(path)
	if (parent === path) return path
	const realParent = realpathExisting(parent, seen)
	return realParent === parent ? path : realParent + path.slice(parent.length)
}
export function parseDotEnv(text) {
	const env = {}
	for (const line of String(text).split('\n')) {
		const t = line.trim()
		if (!t || t.startsWith('#')) continue
		const m = t.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/)
		if (!m) continue
		let v = m[2]
		const quoted = /^(["'])([\s\S]*?)\1\s*(?:#.*)?$/.exec(v)
		if (quoted) v = quoted[2]
		else if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1)
		else {
			const cut = v.search(/\s+#/)
			if (cut >= 0) v = v.slice(0, cut).trimEnd()
		}
		env[m[1]] = v
	}
	return env
}
function expandDotEnv(dotenv, overlay = {}) {
	const out = {}
	for (const [k, v] of Object.entries(dotenv ?? {})) out[k] = expandVars(String(v), {...dotenv, ...out, ...overlay})
	return out
}
function bindHostPath(raw, where = {}) {
	let path = String(raw ?? '')
	if (!path || path.includes('\0')) return path
	const home = where.home
	if (home) {
		if (path === '~' || path.startsWith('~/')) path = `${home}${path.slice(1)}`
		else if (path === '${HOME}' || path.startsWith('${HOME}/')) path = `${home}${path.slice('${HOME}'.length)}`
		else if (path === '$HOME' || path.startsWith('$HOME/')) path = `${home}${path.slice('$HOME'.length)}`
	}
	const cwd = where.cwd ?? where.allowed?.[0]
	if (path.startsWith('/')) path = resolve(path)
	else if (cwd && !path.startsWith('$')) path = resolve(cwd, path)
	return path.replace(/\/+$/, '') || '/'
}
function noteHostPath(raw, where, add, who) {
	const path = bindHostPath(raw, where)
	if (!path || path.includes('\0') || path.startsWith('$')) {
		add('refused', 'invalid path')
		return
	}
	if (CLOCK_FILES.includes(path)) return
	const real = realpathExisting(path)
	if (SOCKET.test(path) || SOCKET.test(real)) add('containers', who)
	else if (/^\/dev(\/|$)/.test(real) && !/^\/dev\/shm/.test(real)) add('devices', real)
	else if (SYSTEM_PATH.test(path) || SYSTEM_PATH.test(real)) add('system', SYSTEM_PATH.test(path) ? path : real)
	else {
		const own = (where.allowed ?? []).some((d) => {
			if (!d) return false
			const typed = String(d).replace(/\/+$/, '')
			const base = realpathExisting(typed)
			if (base !== typed && (refusedMount(base, where.home) || !homeBases(where.home).some((b) => base === b || base.startsWith(`${b}/`)))) return false
			return under(real, base) || under(real, typed)
		})
		const ask = (where.ask ?? []).map((p) => String(p).replace(/\/+$/, ''))
		const asked = ask.some((a) => under(path, a) || under(real, a))
		if (own && !asked) return
		if (refusedMount(real, where.home) || refusedMount(path, where.home)) add('refused', real)
		else add('host-files', real)
	}
}
const COMPOSE_SCAN_MAX = 32
const COMPOSE_DEPTH_MAX = 8
function listedCompose(where, rel) {
	const files = where?.files
	if (!files || typeof rel !== 'string') return undefined
	if (typeof files.get === 'function') {
		const text = files.get(rel)
		return typeof text === 'string' ? text : undefined
	}
	if (Object.prototype.hasOwnProperty.call(files, rel) && typeof files[rel] === 'string') return files[rel]
	return undefined
}
function composeRel(dir, raw) {
	const text = String(raw ?? '').trim()
	if (!text || /[\0$]/.test(text) || text.startsWith('/') || text.startsWith('\\')) return null
	const base = dir ? dir.split('/').filter(Boolean) : []
	if (base.some((seg) => seg === '..' || seg.startsWith('.'))) return null
	const parts = []
	for (const seg of text.split(/[\\/]/)) {
		if (!seg || seg === '.') continue
		if (seg === '..' || seg.startsWith('.') || !/^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(seg)) return null
		parts.push(seg)
	}
	if (!parts.length || base.length + parts.length > 16) return null
	return [...base, ...parts].join('/')
}
function parentRel(rel) {
	const cut = rel.lastIndexOf('/')
	return cut === -1 ? '' : rel.slice(0, cut)
}
function envFileSources(value) {
	const list = Array.isArray(value) ? value : value == null ? [] : [value]
	const out = []
	for (const item of list) {
		if (typeof item === 'string' && item.trim()) out.push(item)
		else if (item && typeof item === 'object' && typeof item.path === 'string' && item.path.trim()) out.push(item.path)
	}
	return out
}
function fileSpecs(block) {
	if (!block || typeof block !== 'object' || Array.isArray(block)) return []
	const out = []
	for (const spec of Object.values(block)) {
		if (!spec || typeof spec !== 'object' || Array.isArray(spec)) continue
		if (typeof spec.file === 'string' && spec.file.trim()) out.push(spec.file)
	}
	return out
}
export function appPermissions(text, where = {}) {
	const found = new Map()
	const add = (id, what) => {
		if (!found.has(id)) found.set(id, new Set())
		if (what) found.get(id).add(String(what))
	}
	const seen = new Set()
	let scanned = 0
	const envLayers = []
	const baseEnv = where.env && typeof where.env === 'object' && !Array.isArray(where.env) ? where.env : null
	const layeredEnv = () => Object.assign({}, ...envLayers)
	const layerActive = () => envLayers.some((layer) => layer && Object.keys(layer).length)
	const substitute = (value) => expandVars(value == null ? '' : String(value), {...layeredEnv(), ...(baseEnv ?? {})}).trim()
	const expand = (value) => {
		const raw = value == null ? '' : String(value)
		if (!layerActive() && !baseEnv) return where.expand ? where.expand(raw) : expandVars(raw, {})
		const text = substitute(raw)
		return where.expand ? where.expand(text) : text
	}
	const at = (dir) => (dir && where.cwd ? {...where, cwd: join(where.cwd, dir)} : where)
	const queueCompose = (raw, dir, kind, depth, pathDir, envExtra) => {
		const rel = composeRel(dir, substitute(raw))
		const label = `${kind}: ${String(raw ?? '').trim().slice(0, 80) || rel || 'file'}`
		if (!rel) {
			add('refused', label)
			return
		}
		if (seen.has(rel)) return
		if (scanned >= COMPOSE_SCAN_MAX || depth > COMPOSE_DEPTH_MAX) {
			add('refused', label)
			return
		}
		const body = listedCompose(where, rel)
		if (body === undefined) {
			add('refused', `${kind}: ${rel}`)
			return
		}
		const fileDir = parentRel(rel)
		walk(body, fileDir, depth + 1, rel, pathDir === undefined ? fileDir : pathDir, envExtra)
	}
	function walk(body, fileDir, depth, rel, pathDir = fileDir, envExtra) {
		if (rel) {
			if (seen.has(rel)) return
			seen.add(rel)
		}
		if (scanned >= COMPOSE_SCAN_MAX || depth > COMPOSE_DEPTH_MAX) {
			add('refused', rel ? `include: ${rel}` : 'include')
			return
		}
		scanned++
		let doc
		try {
			doc = YAML.parse(String(body)) ?? {}
		} catch {
			if (rel) add('refused', `include: ${rel}`)
			return
		}
		if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
			if (rel) add('refused', `include: ${rel}`)
			return
		}
		const local = {}
		if (rel) {
			const projectRel = pathDir || ''
			const envRel = projectRel ? `${projectRel}/.env` : '.env'
			const blocked = where.files?.blocked
			const envText = listedCompose(where, envRel)
			if (blocked && typeof blocked.has === 'function' && blocked.has(envRel)) add('refused', `env_file: ${envRel}`)
			else if (typeof envText === 'string') Object.assign(local, expandDotEnv(parseDotEnv(envText), {...layeredEnv(), ...(baseEnv ?? {})}))
		}
		if (envExtra && typeof envExtra === 'object') Object.assign(local, envExtra)
		envLayers.push(local)
		try {
		const here = at(pathDir)
		for (const file of [...fileSpecs(doc.secrets), ...fileSpecs(doc.configs)]) noteHostPath(expand(file), here, add, 'file')
		for (const [vol, spec] of Object.entries(doc.volumes ?? {})) {
			if (!spec || typeof spec !== 'object' || Array.isArray(spec)) continue
			const opts = spec.driver_opts
			if (!opts || typeof opts !== 'object' || Array.isArray(opts)) continue
			const type = expand(opts.type ?? '').trim().toLowerCase()
			const bound = expand(opts.o ?? '').toLowerCase().split(',').some((part) => part.trim() === 'bind')
			const device = opts.device == null ? '' : expand(opts.device).trim()
			if (type === 'none' || bound || device) noteHostPath(device, here, add, vol)
		}
		const included = doc.include
		if (included != null && included !== false) {
			const list = Array.isArray(included) ? included : [included]
			for (const item of list) {
				if (typeof item === 'string') {
					queueCompose(item, fileDir, 'include', depth)
					continue
				}
				if (!item || typeof item !== 'object' || Array.isArray(item) || typeof item.path !== 'string') {
					add('refused', 'include')
					continue
				}
				const project = item.project_directory
				let projectDir = null
				if (project != null && String(project).trim() !== '') {
					const expanded = substitute(project)
					if (expanded === '.' || expanded === './') projectDir = fileDir
					else if (!expanded || !(projectDir = composeRel(fileDir, expanded))) {
						add('refused', 'include project_directory')
						continue
					}
				}
				const includedRel = composeRel(fileDir, substitute(item.path))
				const hostDir = projectDir === null ? (includedRel ? parentRel(includedRel) : fileDir) : projectDir
				const includeEnv = {}
				const blocked = where.files?.blocked
				for (const env of envFileSources(item.env_file)) {
					noteHostPath(expand(env), at(hostDir), add, 'include')
					const envRel = composeRel(hostDir, substitute(env))
					if (!envRel) {
						add('refused', `env_file: ${String(env).trim().slice(0, 80) || 'file'}`)
						continue
					}
					const envBody = listedCompose(where, envRel)
					if ((blocked && typeof blocked.has === 'function' && blocked.has(envRel)) || typeof envBody !== 'string') add('refused', `env_file: ${envRel}`)
					else Object.assign(includeEnv, expandDotEnv(parseDotEnv(envBody), {...layeredEnv(), ...(baseEnv ?? {})}))
				}
				queueCompose(item.path, fileDir, 'include', depth, projectDir === null ? undefined : projectDir, includeEnv)
			}
		}
		for (const [name, s] of Object.entries(doc.services ?? {})) {
			if (!s || typeof s !== 'object' || (name === 'app_proxy' && !rel)) continue
			if (s.provider != null && s.provider !== false) add('system', `${name} provider`)
			if (s.build != null && s.build !== false) add('system', `${name} build`)
			if (s.extends && typeof s.extends === 'object' && !Array.isArray(s.extends) && s.extends.file != null) queueCompose(s.extends.file, fileDir, 'extends', depth)
			for (const env of envFileSources(s.env_file)) noteHostPath(expand(env), here, add, name)
			if (expand(s.privileged).trim() === 'true') add('privileged', name)
			if (expand(s.network_mode).trim() === 'host') add('host-network', name)
			for (const k of ['pid', 'ipc', 'uts', 'cgroup']) if (s[k] != null && expand(s[k]).trim() === 'host') add('system', `${k}: host`)
			const securityOpt = Array.isArray(s.security_opt) ? s.security_opt : s.security_opt == null ? [] : [s.security_opt]
			for (const o of securityOpt) {
				const item = expand(o).trim()
				if (securityOptBreaksConfinement(item)) add('system', `security_opt: ${item}`)
			}
			for (const v of s.volumes ?? []) {
				const type = typeof v === 'object' ? v?.type : null
				if (type === 'volume' || type === 'tmpfs') continue
				if (typeof v === 'string' && !v.includes(':')) continue
				const orig = typeof v === 'string' ? v.trim() : String(v?.source ?? '').trim()
				const raw = typeof v === 'string' ? expand(v).split(':')[0] : String(expand(v?.source ?? ''))
				const looksBind = type === 'bind' || raw.startsWith('/') || raw.startsWith('$') || raw.startsWith('~') || raw.startsWith('.') || raw.includes('/') || (!raw && (type === 'bind' || orig.startsWith('$') || orig.startsWith('~') || orig.startsWith('/') || orig.startsWith('.')))
				if (SOCKET.test(raw)) add('containers', name)
				else if (looksBind) noteHostPath(raw, here, add, name)
			}
			for (const d of s.devices ?? []) add('devices', String(typeof d === 'string' ? d.split(':')[0] : d?.source ?? 'device'))
			for (const c of s.cap_add ?? []) {
				const cap = expand(c).trim().toUpperCase().replace(/^CAP_/, '')
				if (/^(SYS_ADMIN|ALL)$/.test(cap)) add('privileged', cap)
				else if (/^(NET_ADMIN|NET_RAW|SYS_MODULE)$/.test(cap)) add('network', cap)
				else if (!/^(CHOWN|DAC_OVERRIDE|FOWNER|FSETID|SETUID|SETGID|SETPCAP|NET_BIND_SERVICE|KILL|AUDIT_WRITE|MKNOD|SETFCAP|SYS_CHROOT|SYS_NICE|SYS_RESOURCE|IPC_LOCK)$/.test(cap)) add('system', cap)
			}
			if (s.sysctls && Object.keys(s.sysctls).length) add('network', 'sysctls')
			const expandPort = (v) => expand(v)
			for (const p of s.ports ?? []) {
				const long = !!p && typeof p === 'object'
				const spec = expandPort(long ? String(p.published ?? '') : String(p).split('/')[0])
				const parts = long ? null : spec.split(':')
				const hostPort = long ? spec : parts.length >= 3 ? parts[parts.length - 2] : parts.length === 2 ? parts[0] : ''
				const host = Number(String(hostPort).split('-')[0])
				if (Number.isInteger(host) && host > 0 && host < 1024) add('low-ports', host)
			}
		}
		} finally {
			envLayers.pop()
		}
	}
	walk(String(text ?? ''), '', 0)
	return [...found].map(([id, set]) => ({id, ...(PERMISSIONS[id] ?? {label: 'Not allowed', detail: 'This server never gives an app these folders.'}), what: [...set].slice(0, 8)}))
}

function composeFileMapEmpty() {
	const files = new Map()
	files.blocked = new Set()
	return files
}
const envFileRel = (rel) => rel === '.env' || rel.endsWith('/.env')
const BINARY_SIDECAR = /\.(png|jpe?g|gif|webp|ico|zip|gz|tgz|wasm|so|bin|pdf|woff2?|ttf|otf|mp3|mp4|webm|iso|dmg)$/i
const textSidecar = (rel) => !!rel && !envFileRel(rel) && !/\.ya?ml$/i.test(rel) && !BINARY_SIDECAR.test(rel)
const envLikeName = (name) => name === '.env' || name.endsWith('.env')
const envLikeRel = (rel) => envFileRel(rel) || envLikeName(rel.split('/').pop() ?? '')
const preferredCompose = (name) => /^(docker-compose|compose|omarchy-compose|compose\.omarchy)\.ya?ml$/i.test(name)
async function composeFileMap(dir) {
	const files = composeFileMapEmpty()
	if (typeof dir !== 'string' || !dir) return files
	const root = await realpath(dir).catch(() => null)
	if (!root) return files
	const pending = ['']
	const seen = new Set()
	let visits = 0
	let yaml = 0
	let envFiles = 0
	let sidecars = 0
	const remember = async (rel, size, bucket) => {
		if (files.has(rel) || files.blocked.has(rel)) return
		const full = bucket === 'env' ? envFiles >= COMPOSE_SCAN_MAX : sidecars >= COMPOSE_SCAN_MAX
		if (full || size > 200_000) {
			files.blocked.add(rel)
			return
		}
		const text = await readFile(join(dir, rel), 'utf8').catch(() => null)
		if (typeof text !== 'string' || text.includes('\0') || text.length > 200_000) files.blocked.add(rel)
		else files.set(rel, text)
		if (bucket === 'env') envFiles++
		else sidecars++
	}
	const pullCompose = async (rel) => {
		const text = files.get(rel)
		if (typeof text !== 'string') return
		let doc
		try { doc = YAML.parse(text) } catch { return }
		if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return
		const base = parentRel(rel)
		const included = doc.include
		if (included == null || included === false) return
		const list = Array.isArray(included) ? included : [included]
		for (const item of list) {
			const raw = typeof item === 'string' ? item : item && typeof item === 'object' && !Array.isArray(item) ? item.path : ''
			const child = composeRel(base, String(raw ?? ''))
			let host = child ? parentRel(child) : base
			if (item && typeof item === 'object' && !Array.isArray(item) && item.project_directory != null && String(item.project_directory).trim() !== '') {
				const project = String(item.project_directory).trim()
				if (project === '.' || project === './') host = base
				else {
					const projectDir = composeRel(base, project)
					if (projectDir) host = projectDir
				}
			}
			await readProjectEnv(host)
			if (child) pending.unshift(child)
			if (item && typeof item === 'object' && !Array.isArray(item)) {
				for (const env of envFileSources(item.env_file)) {
					const envRel = composeRel(host, String(env))
					if (envRel) pending.unshift(envRel)
				}
			}
		}
	}
	const blockUnreadEnv = (envRel) => {
		if (!envRel || seen.has(envRel) || files.has(envRel)) return
		files.blocked.add(envRel)
	}
	const readProjectEnv = async (dirRel) => {
		const envRel = dirRel ? `${dirRel}/.env` : '.env'
		if (seen.has(envRel)) return
		seen.add(envRel)
		if (files.has(envRel) || files.blocked.has(envRel)) return
		const envAbs = join(dir, envRel)
		const envStat = await lstat(envAbs).catch(() => null)
		if (!envStat || (!envStat.isFile() && !envStat.isSymbolicLink())) return
		if (envStat.isSymbolicLink()) {
			const target = await realpath(envAbs).catch(() => null)
			if (!target || (target !== root && !target.startsWith(root + sep))) {
				files.blocked.add(envRel)
				return
			}
			const followed = await stat(envAbs).catch(() => null)
			if (!followed?.isFile()) return
			await remember(envRel, followed.size, 'env')
			return
		}
		await remember(envRel, envStat.size, 'env')
	}
	const rememberYaml = async (rel, size) => {
		if (!/\.ya?ml$/i.test(rel) || size > 200_000 || yaml >= COMPOSE_SCAN_MAX || files.has(rel)) return
		const text = await readFile(join(dir, rel), 'utf8').catch(() => null)
		if (typeof text !== 'string' || text.includes('\0') || text.length > 200_000) return
		files.set(rel, text)
		yaml++
		await readProjectEnv(parentRel(rel))
		await pullCompose(rel)
	}
	const takeFile = async (rel, size) => {
		if (envLikeRel(rel)) await remember(rel, size, 'env')
		else if (textSidecar(rel)) await remember(rel, size, 'side')
		else await rememberYaml(rel, size)
	}
	const sidecarPending = (item) => textSidecar(item) && !envLikeRel(item)
	while (pending.length && visits < 2000 && (yaml < COMPOSE_SCAN_MAX || envFiles < COMPOSE_SCAN_MAX || (sidecars < COMPOSE_SCAN_MAX && pending.some(sidecarPending)))) {
		const rel = pending.shift()
		visits++
		if (seen.has(rel)) continue
		seen.add(rel)
		const abs = rel ? join(dir, rel) : dir
		const st = await lstat(abs).catch(() => null)
		if (!st) continue
		const outside = async () => {
			const target = await realpath(abs).catch(() => null)
			return !target || (target !== root && !target.startsWith(root + sep))
		}
		if (st.isSymbolicLink()) {
			if (await outside()) {
				if (envLikeRel(rel) || textSidecar(rel)) files.blocked.add(rel)
				continue
			}
			const followed = await stat(abs).catch(() => null)
			if (!followed || !rel) continue
			if (followed.isDirectory()) {
				blockUnreadEnv(`${rel}/.env`)
				continue
			}
			if (!followed.isFile()) continue
			await takeFile(rel, followed.size)
			continue
		}
		if (st.isDirectory()) {
			if (rel && envFileRel(rel)) continue
			if (rel.split('/').filter(Boolean).length >= COMPOSE_DEPTH_MAX) {
				blockUnreadEnv(`${rel}/.env`)
				continue
			}
			const names = await readdir(abs).catch(() => [])
			const envs = []
			const composes = []
			const filesQ = []
			const dirs = []
			for (const name of names) {
				if (!name) continue
				if (name === 'node_modules') {
					files.blocked.add(rel ? `${rel}/node_modules/.env` : 'node_modules/.env')
					continue
				}
				if (name.startsWith('.') && name !== '.env') continue
				const next = rel ? `${rel}/${name}` : name
				if (preferredCompose(name)) composes.push(next)
				else if (envLikeName(name)) envs.push(next)
				else {
					const child = await lstat(join(abs, name)).catch(() => null)
					if (child?.isDirectory()) dirs.push(next)
					else filesQ.push(next)
				}
			}
			for (const next of envs) pending.unshift(next)
			for (const next of composes) pending.unshift(next)
			for (const next of filesQ) pending.push(next)
			for (const next of dirs) pending.push(next)
			continue
		}
		if (!st.isFile() || !rel) continue
		await takeFile(rel, st.size)
	}
	for (const item of pending) {
		if (!item || seen.has(item)) continue
		const abs = join(dir, item)
		const st = await lstat(abs).catch(() => null)
		if (!st) continue
		let followed = st
		if (st.isSymbolicLink()) {
			const target = await realpath(abs).catch(() => null)
			if (!target || (target !== root && !target.startsWith(root + sep))) {
				if (envLikeRel(item) || textSidecar(item)) files.blocked.add(item)
				continue
			}
			followed = await stat(abs).catch(() => null)
			if (!followed) continue
		}
		if (followed.isDirectory()) blockUnreadEnv(`${item}/.env`)
		else if (!files.has(item) && (envLikeRel(item) || textSidecar(item))) files.blocked.add(item)
	}
	return files
}

export function expandVars(text, env) {
	const s = String(text)
	let out = ''
	for (let i = 0; i < s.length; i++) {
		if (s[i] !== '$') {
			out += s[i]
			continue
		}
		const braced = s[i + 1] === '{'
		const nameAt = braced ? i + 2 : i + 1
		const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(s.slice(nameAt))
		if (!name) {
			out += '$'
			continue
		}
		let j = nameAt + name[0].length
		let colon = false
		let op = ''
		let arg = ''
		if (braced) {
			if (s[j] === ':') {
				colon = true
				j++
			}
			if (s[j] === '-' || s[j] === '+' || s[j] === '?') {
				op = s[j++]
				const start = j
				let depth = 0
				while (j < s.length) {
					if (s[j] === '$' && s[j + 1] === '{') {
						depth++
						j += 2
						continue
					}
					if (s[j] === '}') {
						if (depth === 0) break
						depth--
					}
					j++
				}
				if (s[j] !== '}') {
					out += '$'
					continue
				}
				arg = s.slice(start, j)
			} else if (s[j] !== '}') {
				out += '$'
				continue
			}
		}
		const v = env[name[0]]
		const empty = v === undefined || (colon && v === '')
		const repl = op === '-' ? (empty ? expandVars(arg, env) : v) : op === '+' ? (empty ? '' : expandVars(arg, env)) : (v ?? '')
		out += repl
		i = braced ? j : j - 1
	}
	return out
}

export function folderChoices(list) {
	if (!Array.isArray(list)) return []
	return list
		.filter((f) => f && typeof f.id === 'string' && /^[a-z][a-z0-9_]{0,30}$/.test(f.id))
		.slice(0, 4)
		.map((f) => ({
			id: f.id,
			label: String(f.label ?? f.id).slice(0, 80),
			detail: typeof f.detail === 'string' ? f.detail.slice(0, 400) : '',
			suggest: typeof f.suggest === 'string' && /^[A-Za-z0-9][\w .-]{0,60}$/.test(f.suggest) ? f.suggest : null,
		}))
}

export function parseMcp(raw) {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
	const service = raw.service
	const port = typeof raw.port === 'string' && raw.port.trim() ? Number(raw.port) : raw.port
	const path = raw.path
	const transport = raw.transport
	if (typeof service !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/.test(service)) return null
	if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) return null
	if (typeof path !== 'string' || !/^\/[^\s?#]{0,200}$/.test(path)) return null
	if (transport !== 'http' && transport !== 'sse') return null
	return {service, port, path, transport}
}
export const folderVar = (id) => `FOLDER_${id.toUpperCase()}`
export function folderAllowed(path, home, isDirectory = null) {
	if (typeof path !== 'string' || !path.startsWith('/') || path.includes('\0')) return false
	const p = resolve(path)
	if (p !== path.replace(/\/+$/, '')) return false
	if (refusedMount(p, home)) return false
	const root = homeBases(home).find((b) => p.startsWith(`${b}/`))
	if (root) {
		if (p.slice(root.length).split('/').some((part) => part.startsWith('.'))) return false
		return true
	}
	if (typeof isDirectory !== 'function') return true
	return isDirectory(p) === true
}
export function folderNeedsCreate(path, home) {
	if (!folderAllowed(path, home)) return false
	const p = resolve(String(path)).replace(/\/+$/, '')
	return homeBases(home).some((b) => p.startsWith(`${b}/`))
}

function composeValueText(text) {
	const raw = String(text)
	try {
		const doc = YAML.parse(raw)
		if (doc && typeof doc === 'object') {
			const parts = []
			const walk = (v) => {
				if (typeof v === 'string') parts.push(v)
				else if (Array.isArray(v)) for (const x of v) walk(x)
				else if (v && typeof v === 'object') for (const x of Object.values(v)) walk(x)
			}
			walk(doc)
			return parts.join('\n')
		}
	} catch {
	}
	return raw
		.split('\n')
		.map((line) => {
			if (line.trim().startsWith('#')) return ''
			let out = ''
			let quote = ''
			for (let i = 0; i < line.length; i++) {
				const c = line[i]
				if (quote) {
					out += c
					if (c === quote && line[i - 1] !== '\\') quote = ''
					continue
				}
				if (c === '"' || c === "'") {
					quote = c
					out += c
					continue
				}
				if (c === '#' && (i === 0 || /\s/.test(line[i - 1]))) break
				out += c
			}
			return out
		})
		.join('\n')
}

export function missingVars(text, alsoProvided = []) {
	const out = new Set()
	for (const m of composeValueText(text).replace(/\$\$/g, '').matchAll(/\$(?:\{([A-Za-z_][A-Za-z0-9_]*)([^}]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g)) {
		const name = m[1] ?? m[3]
		const rest = m[2] ?? ''
		if (/^:?[-=+]/.test(rest)) continue
		if (!PROVIDED.has(name) && !alsoProvided.includes(name) && !/^FOLDER_[A-Z0-9_]+$/.test(name)) out.add(name)
	}
	return [...out]
}

function securityOptBreaksConfinement(value) {
	const s = String(value ?? '').trim().toLowerCase()
	if (s === 'label=disable' || s === 'label:disable') return true
	return /^[^=:]+[=:]unconfined$/.test(s)
}

function execP(cmd, args, {env, cwd, timeout = 10 * 60_000} = {}) {
	return new Promise((resolve, reject) => {
		execFile(cmd, args, {cwd, timeout, maxBuffer: 32 * 1024 * 1024, env: {...process.env, ...env}}, (error, stdout, stderr) => {
			if (error) {
				error.message = stoppedMessage(cmd, error, timeout) ?? `${cmd}: ${(stderr || error.message).toString().trim().split('\n').slice(-3).join(' ')}`
				return reject(error)
			}
			resolve(stdout.toString())
		})
	})
}
const exists = (p) => access(p).then(() => true, () => false)
function placementTarget(real, probe, clean) {
	const rest = clean.slice(probe.length)
	if (!rest) return real
	return rest.startsWith('/') ? `${real}${rest}` : `${real}/${rest}`
}
export async function checkPlacedFolder(path, home) {
	const clean = String(path ?? '').replace(/\/+$/, '')
	if (!folderAllowed(clean, home)) return {ok: false, create: false, path: clean, reason: 'refused'}
	let probe = clean
	while (!(await exists(probe))) {
		const parent = probe.slice(0, probe.lastIndexOf('/')) || '/'
		if (parent === probe) break
		probe = parent
	}
	const real = await realpath(probe).catch(() => probe)
	const target = placementTarget(real, probe, clean)
	if (real !== probe) {
		if (!folderAllowed(target, home)) return {ok: false, create: false, path: clean, reason: 'symlink'}
		const leftHome = !homeBases(home).some((b) => target === b || target.startsWith(`${b}/`))
		if (leftHome) {
			const dir = await exists(target) && (await stat(target)).isDirectory()
			if (!dir) return {ok: false, create: false, path: clean, reason: 'missing'}
			return {ok: true, create: false, path: target}
		}
	}
	const there = await exists(clean)
	if (there && !(await stat(clean)).isDirectory()) return {ok: false, create: false, path: clean, reason: 'missing'}
	const create = folderNeedsCreate(clean, home)
	if (!create && (!there || !(await stat(clean)).isDirectory())) return {ok: false, create: false, path: clean, reason: 'missing'}
	return {ok: true, create, path: clean}
}
export async function pathUsable(path, home) {
	const clean = String(path ?? '').replace(/\/+$/, '')
	if (!clean.startsWith('/') || clean.includes('\0')) return false
	if (!folderAllowed(clean, home)) return false
	try {
		let probe = clean
		while (!(await exists(probe))) {
			const parent = probe.slice(0, probe.lastIndexOf('/')) || '/'
			if (parent === probe) break
			probe = parent
		}
		const real = await realpath(probe).catch(() => probe)
		const target = placementTarget(real, probe, clean)
		if (real !== probe && !folderAllowed(target, home)) return false
		const info = await stat(clean)
		if (!info.isDirectory()) return false
		await access(clean, constants.R_OK | constants.X_OK)
		return true
	} catch {
		return false
	}
}
const LOAD_CONCURRENCY = 16

async function mapPool(items, n, fn) {
	const out = new Array(items.length)
	let i = 0
	await Promise.all(
		Array.from({length: Math.min(n, items.length)}, async () => {
			while (i < items.length) {
				const idx = i++
				out[idx] = await fn(items[idx], idx)
			}
		}),
	)
	return out
}
const portFree = (port) =>
	new Promise((resolve) => {
		const s = net.createServer()
		s.once('error', () => resolve(false))
		s.listen(port, '0.0.0.0', () => s.close(() => resolve(true)))
	})
const parseCookies = (h = '') => Object.fromEntries(h.split(';').map((c) => c.trim().split('=')).filter(([k]) => k).map(([k, ...v]) => [k, decodeURIComponent(v.join('='))]))

async function readYaml(dir, names) {
	for (const n of names) {
		try {
			return {name: n, data: YAML.parse(await readFile(join(dir, n), 'utf8'))}
		} catch (e) {
			if (e.code !== 'ENOENT') throw e
		}
	}
	return null
}

async function readFirst(dir, names) {
	for (const n of names) {
		try {
			return {name: n, text: await readFile(join(dir, n), 'utf8')}
		} catch (e) {
			if (e.code !== 'ENOENT') throw e
		}
	}
	return null
}

const LIST_FIELDS = [
	'id', 'name', 'tagline', 'icon', 'category', 'version', 'installSize', 'developer', 'unsupported', 'caution', 'addedAt',
	'needs', 'dependencies', 'implements', 'port', 'path', 'web', 'shared', 'folders', 'openPorts',
	'requiresHttps', 'system', 'defaultUsername', 'defaultPassword', 'deterministicPassword', 'repo', 'oidc',
]
const DETAIL_FIELDS = [...LIST_FIELDS, 'description', 'releaseNotes', 'gallery', 'website', 'permissions']

function pickFields(a, keys) {
	const out = {}
	for (const k of keys) if (a[k] !== undefined) out[k] = a[k]
	return out
}

function installSizeOf(v) {
	if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) return undefined
	return v
}

function toList(a) {
	return {...pickFields(a, LIST_FIELDS), ...(Array.isArray(a.gallery) && a.gallery.length ? {shots: a.gallery.length} : {})}
}

function toDetail(a) {
	return pickFields(a, DETAIL_FIELDS)
}

const listingText = (v) => (typeof v === 'string' ? v : typeof v === 'number' && Number.isFinite(v) ? String(v) : typeof v === 'boolean' ? String(v) : undefined)
const APP_PATH_BASE = 'http://app.invalid'
export function appPath(raw) {
	if (typeof raw !== 'string' || raw === '') return ''
	let url
	try {
		url = new URL(raw, APP_PATH_BASE)
	} catch {
		return ''
	}
	if (url.origin !== APP_PATH_BASE) return ''
	const path = `${url.pathname}${url.search}${url.hash}`
	if (!path.startsWith('/') || path.startsWith('//')) return ''
	try {
		if (new URL(path, APP_PATH_BASE).origin !== APP_PATH_BASE) return ''
	} catch {
		return ''
	}
	return path
}
const stringList = (v) => (Array.isArray(v) ? v.map((x) => (typeof x === 'string' ? x : typeof x === 'number' && Number.isFinite(x) ? String(x) : null)).filter(Boolean) : [])
function orderNeeds(id, byId, seen = new Set(), out = []) {
	for (const d of stringList(byId.get(id)?.a.dependencies)) {
		if (d === id || seen.has(d)) continue
		seen.add(d)
		orderNeeds(d, byId, seen, out)
		out.push(d)
	}
	return out
}
function dependencyLoop(id, byId) {
	const path = new Set()
	const clear = new Set()
	const visit = (cur) => {
		if (path.has(cur)) return true
		if (clear.has(cur)) return false
		const row = byId.get(cur)
		if (!row) return false
		path.add(cur)
		for (const d of stringList(row.a.dependencies)) if (visit(d)) return true
		path.delete(cur)
		clear.add(cur)
		return false
	}
	return visit(id)
}
const varName = (v) => /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(String(v ?? '').trim())?.[1] ?? null
class KeptSource {
	constructor(source) {
		this.source = source
	}
}
function emitCompose(doc) {
	YAML.visit(doc, {
		Scalar(_key, node) {
			if (typeof node.source === 'string' && (typeof node.value === 'number' || typeof node.value === 'bigint')) node.value = new KeptSource(node.source)
		},
	})
	const schema = doc.schema.clone()
	schema.tags.unshift({
		identify: (value) => value instanceof KeptSource,
		default: true,
		tag: 'tag:yaml.org,2002:str',
		stringify: (node) => node.value.source,
	})
	doc.schema = schema
	return doc.toString({lineWidth: 0})
}
const pairKey = (pair) => (YAML.isScalar(pair.key) ? String(pair.key.value) : String(pair.key))
const asJSON = (item) => (item && typeof item.toJSON === 'function' ? item.toJSON() : item)
function appendPort(svc, spec) {
	const ports = svc.get('ports')
	if (YAML.isSeq(ports)) ports.items.push(new YAML.Scalar(spec))
	else if (ports == null) svc.set('ports', [spec])
	else if (Array.isArray(ports)) svc.set('ports', [...ports, spec])
	else svc.set('ports', [...(typeof ports === 'string' ? [...ports] : [ports]), spec])
}
function retainPorts(svc, keep) {
	const ports = svc.get('ports')
	if (YAML.isSeq(ports)) ports.items = ports.items.filter((item) => keep(asJSON(item)))
	else if (Array.isArray(ports)) svc.set('ports', ports.filter((item) => keep(asJSON(item))))
}
function hostPortNumber(spec, expand) {
	const long = !!spec && typeof spec === 'object'
	const raw = long ? String(spec.published ?? '') : String(spec ?? '').split('/')[0]
	const expanded = expand ? expand(raw) : String(raw)
	const parts = long ? null : expanded.split(':')
	const hostPort = long ? expanded : parts.length >= 3 ? parts[parts.length - 2] : parts.length === 2 ? parts[0] : ''
	const host = Number(String(hostPort).split('-')[0])
	return Number.isInteger(host) && host > 0 ? host : null
}
function dropLowPorts(text, expand) {
	const doc = YAML.parseDocument(String(text ?? ''))
	const services = doc.get('services')
	if (!YAML.isMap(services)) return text
	for (const pair of services.items) {
		if (!YAML.isMap(pair.value)) continue
		retainPorts(pair.value, (p) => {
			const host = hostPortNumber(p, expand)
			return !(host && host < 1024)
		})
	}
	return emitCompose(doc)
}
const SHARED_IMAGES = new Set(['nginx', 'nginxinc/nginx-unprivileged', 'httpd', 'caddy', 'traefik', 'alpine', 'busybox', 'ubuntu', 'debian', 'node', 'python', 'php', 'postgres', 'redis', 'mariadb', 'mysql', 'mongo', 'linuxserver/nginx', 'linuxserver/code-server', 'jlesage/firefox'])
const GENERIC_IMAGE_NAMES = new Set(['server', 'frontend', 'backend', 'webapp', 'webui', 'client', 'master', 'latest', 'stable', 'service', 'worker', 'nginx', 'proxy'])
export function imageName(ref) {
	let r = String(ref ?? '').trim().toLowerCase().replace(/@sha256:[a-f0-9]+$/, '')
	const slash = r.indexOf('/')
	if (slash > 0 && /[.:]|^localhost$/.test(r.slice(0, slash))) r = r.slice(slash + 1)
	r = r.replace(/:[^/:]+$/, '').replace(/^library\//, '')
	return r && !/\$/.test(r) ? r : ''
}
export function addedAtOf(v) {
	const t = typeof v === 'number' ? v : typeof v === 'string' ? Date.parse(v) : NaN
	return Number.isFinite(t) && t > Date.UTC(2000, 0, 1) && t < Date.now() + 86_400_000 ? t : null
}
export function mainImage(text, webService) {
	try {
		const services = YAML.parse(String(text ?? ''))?.services ?? {}
		const own = (x) => x && typeof x === 'object' && imageName(x.image) && !SHARED_IMAGES.has(imageName(x.image))
		const svc = [webService && services[webService], ...Object.values(services)].find(own)
		return imageName(svc?.image) || undefined
	} catch {
		return undefined
	}
}
export function sameAppKeys(app) {
	const keys = [`id:${String(app.id ?? '').toLowerCase()}`]
	const name = String(app.name ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '')
	if (name.length >= 3) keys.push(`name:${name}`)
	const image = imageName(app.image)
	if (image && !SHARED_IMAGES.has(image)) {
		keys.push(`image:${image}`)
		const base = image.split('/').pop().replace(/[^a-z0-9]+/g, '')
		if (base.length >= 5 && !GENERIC_IMAGE_NAMES.has(base)) keys.push(`name:${base}`)
	}
	return [...new Set(keys)]
}
const squash = (v) => String(v ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '')
function related(key, a, b) {
	const x = squash(a.name)
	const y = squash(b.name)
	if (key.startsWith('id:') || (key === `name:${x}` && key === `name:${y}`)) return true
	return x.length >= 4 && y.length >= 4 && (x.slice(0, 4) === y.slice(0, 4) || x.includes(y) || y.includes(x))
}
export function withoutDuplicates(stores, installed = []) {
	const seen = new Map()
	const keep = new Set()
	for (const st of stores) {
		for (const a of st.apps) {
			if (!installed.some((x) => x.id === a.id && (!x.store || x.store.toLowerCase() === String(st.url).toLowerCase()))) continue
			keep.add(a)
			for (const k of sameAppKeys(a)) if (!seen.has(k)) seen.set(k, {url: st.url, app: a})
		}
	}
	return stores.map((st) => {
		const apps = st.apps.filter((a) => keep.has(a) || !sameAppKeys(a).some((k) => seen.has(k) && seen.get(k).url !== st.url && related(k, a, seen.get(k).app)))
		for (const a of apps) for (const k of sameAppKeys(a)) if (!seen.has(k)) seen.set(k, {url: st.url, app: a})
		return {...st, apps}
	})
}

const FIXED_PORTS = new Set([1883, 1900, 3478, 5353, 8883, 21027, 22000, 25565, 27015, 32400, 32410, 32412, 32413, 32414, 32469, 41641, 51820])
export function portIsFixed(port, proto = 'tcp') {
	return port < 1024 || proto === 'udp' || proto === 'sctp' || FIXED_PORTS.has(port)
}
export function publishedHostPorts(text, expand = (v) => expandVars(String(v), {})) {
	const doc = YAML.parse(String(text ?? '')) ?? {}
	const out = []
	for (const [service, svc] of Object.entries(doc.services ?? {})) {
		if (!svc || typeof svc !== 'object' || svc.network_mode === 'host') continue
		for (const item of Array.isArray(svc.ports) ? svc.ports : []) {
			const long = !!item && typeof item === 'object'
			const raw = long ? String(item.published ?? '') : expand(String(item))
			const proto = long ? String(item.protocol ?? 'tcp') : (raw.split('/')[1] ?? 'tcp')
			const parts = long ? null : raw.split('/')[0].split(':')
			const ip = long ? String(item.host_ip ?? '') : parts.length >= 3 ? parts.slice(0, -2).join(':') : ''
			if (ip === '127.0.0.1' || ip === '::1' || ip === '[::1]') continue
			const hostPart = long ? expand(raw) : parts.length >= 2 ? parts[parts.length - 2] : ''
			if (!/^\d+$/.test(String(hostPart))) continue
			out.push({service, host: Number(hostPart), proto, item})
		}
	}
	return out
}
function movePorts(text, moves, expand) {
	if (!moves || !Object.keys(moves).length) return text
	const doc = YAML.parseDocument(String(text ?? ''))
	const services = doc.get('services')
	if (!YAML.isMap(services)) return text
	for (const pair of services.items) {
		if (!YAML.isMap(pair.value)) continue
		const ports = pair.value.get('ports')
		if (!YAML.isSeq(ports)) continue
		ports.items = ports.items.map((node) => {
			const item = asJSON(node)
			if (item && typeof item === 'object') {
				const to = moves[String(expand(String(item.published ?? '')))]
				return to ? doc.createNode({...item, published: String(to)}) : node
			}
			const raw = expand(String(item))
			const [spec, proto] = raw.split('/')
			const parts = spec.split(':')
			if (parts.length < 2) return node
			const to = moves[parts[parts.length - 2]]
			if (!to) return node
			parts[parts.length - 2] = String(to)
			return doc.createNode(`${parts.join(':')}${proto ? `/${proto}` : ''}`)
		})
	}
	return emitCompose(doc)
}
export function prepareCompose(appId, text, allocatePort, {shared = false, vars = {}, web = null, mcp = null} = {}) {
	const doc = YAML.parseDocument(String(text ?? ''))
	if (doc.errors.length) throw doc.errors[0]
	if (!doc.contents) doc.contents = doc.createNode({})
	if (!YAML.isMap(doc.contents)) throw new Error('Compose file must be a mapping')
	const serviceNodes = doc.get('services')
	if (!YAML.isMap(serviceNodes)) throw new Error('This app’s compose file lists no services, so there is nothing to start')
	const proxyNode = serviceNodes.get('app_proxy')
	const envNode = YAML.isMap(proxyNode) ? proxyNode.get('environment') : null
	const proxy = YAML.isMap(envNode) ? (envNode.toJSON() ?? {}) : {}
	serviceNodes.delete('app_proxy')
	doc.delete('version')
	for (const pair of serviceNodes.items) {
		const s = pair.value
		if (!YAML.isMap(s)) continue
		if (s.has('userns_mode')) {
			console.error(`[omarchyd] ${appId}: userns_mode is ignored by Podman and was left out of ${pairKey(pair)}`)
			s.delete('userns_mode')
		}
		const dep = s.get('depends_on')
		if (YAML.isSeq(dep)) dep.items = dep.items.filter((item) => asJSON(item) !== 'app_proxy')
		else if (YAML.isMap(dep)) dep.delete('app_proxy')
		if (!s.get('container_name') && s.get('network_mode') !== 'host') s.set('container_name', `${appId}_${pairKey(pair)}_1`)
	}
	if (shared) {
		const existing = doc.get('networks')
		if (YAML.isMap(existing)) existing.set('default', {name: SHARED_NETWORK, external: true})
		else doc.set('networks', {...(existing && typeof existing === 'object' && !Array.isArray(existing) ? existing : {}), default: {name: SHARED_NETWORK, external: true}})
	}
	const byName = {}
	for (const pair of serviceNodes.items) if (YAML.isMap(pair.value)) byName[pairKey(pair)] = pair.value
	const services = Object.fromEntries(Object.entries(byName).map(([k, n]) => [k, n.toJSON() ?? {}]))
	const resolved = (v) => {
		const n = varName(v)
		return n && vars[n] !== undefined ? String(vars[n]) : String(v ?? '')
	}
	const appPort = Number(resolved(proxy.APP_PORT))
	const host = String(proxy.APP_HOST ?? '').trim()
	let internalPort = null
	let webContainerPort = null
	let boundService = null
	const containerPort = (p) => Number(String(typeof p === 'object' ? p.target : p).split('/')[0].split(':').pop())
	if (Number.isInteger(appPort) && appPort > 0) {
		webContainerPort = appPort
		if (/^\$\{?GATEWAY_IP\}?$/.test(host) || host === '127.0.0.1') {
			internalPort = appPort
		} else {
			const name = host.replace(new RegExp(`^${appId}[_-]`), '').replace(/[_-]\d+$/, '')
			const byContainer = Object.keys(services).find((k) => services[k]?.container_name === host)
			const hostVar = varName(host)
			const byAddress = hostVar ? Object.keys(services).find((k) => varName(services[k]?.networks?.default?.ipv4_address) === hostVar) : null
			const key = services[host] ? host : services[name] ? name : byContainer ? byContainer : byAddress ? byAddress : Object.keys(services).length === 1 ? Object.keys(services)[0] : null
			if (!key) throw new Error(`Can’t tell which service is the web interface (${host || 'none named'})`)
			internalPort = allocatePort()
			appendPort(byName[key], `127.0.0.1:${internalPort}:${appPort}`)
			boundService = key
		}
	}
	if (!internalPort && web && services[web.service] && Number.isInteger(web.port)) {
		const svc = byName[web.service]
		webContainerPort = web.port
		if (services[web.service].network_mode === 'host') {
			internalPort = null
		} else {
			retainPorts(svc, (p) => containerPort(p) !== web.port)
			internalPort = allocatePort()
			appendPort(svc, `127.0.0.1:${internalPort}:${web.port}`)
			boundService = web.service
		}
	}
	const mcpPort = typeof mcp?.port === 'string' && mcp.port.trim() ? Number(mcp.port) : mcp?.port
	const mcpSvc = mcp?.service ? services[mcp.service] : null
	let mcpInternalPort = null
	const sameBinding = boundService !== null && mcp?.service === boundService && webContainerPort !== null && mcpPort === webContainerPort
	if (mcpSvc && typeof mcpPort === 'number' && Number.isInteger(mcpPort) && mcpPort >= 1 && mcpPort <= 65535) {
		if (sameBinding) mcpInternalPort = internalPort
		else if (mcpSvc.network_mode !== 'host') {
			retainPorts(byName[mcp.service], (p) => containerPort(p) !== mcpPort)
			mcpInternalPort = allocatePort()
			appendPort(byName[mcp.service], `127.0.0.1:${mcpInternalPort}:${mcpPort}`)
		} else if (boundService === null && internalPort && webContainerPort !== null && mcpPort === webContainerPort) {
			mcpInternalPort = internalPort
		}
	}
	return {text: emitCompose(doc), internalPort, mcpInternalPort}
}

const LAN_HELPER = '/usr/local/libexec/omarchy-server/helper.mjs'
const WIRED_NEEDED = 'A wired connection is needed.'
const LAN_NAME_TAKEN = 'A guest cannot use this server’s name.'
const LAN_NAME_USED = 'That name is already used on this computer.'
const sanitizeAppHost = (name) => String(name ?? '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 63).replace(/-+$/, '')
function hostnameTaken(published, host) {
	const server = String(host ?? '')
	if (!server) return false
	return !guestHostnameAllowed(published, server) || !guestHostnameAllowed(published, server.split('.')[0])
}
export function appLanHostname(appId, serverHost = os.hostname()) {
	let host = sanitizeAppHost(appId) || 'app'
	if (hostnameTaken(host, serverHost)) host = sanitizeAppHost(`${host}-app`) || 'app'
	if (hostnameTaken(host, serverHost)) host = 'app'
	return host
}
export function chosenAppLanName(appId, lanName, serverHost = os.hostname()) {
	let raw = String(lanName ?? '').trim()
	if (/\.local$/i.test(raw)) raw = raw.slice(0, -6)
	return sanitizeAppHost(raw) || appLanHostname(appId, serverHost)
}
function serviceHostNetwork(svc) {
	return String(svc?.get?.('network_mode') ?? svc?.network_mode ?? '').trim() === 'host'
}
function webServiceName(services, webService) {
	const names = services.items.map(pairKey)
	if (webService && names.includes(webService)) return webService
	if (names.includes('web')) return 'web'
	if (names.length === 1) return names[0]
	return names[0] ?? null
}
function setLanNetworks(svc, names) {
	svc.set('networks', names)
}
function dropLanNetwork(svc) {
	const nets = svc.get('networks')
	if (YAML.isSeq(nets)) {
		const kept = nets.items.filter((item) => String(item?.value ?? item) !== 'lan')
		if (!kept.length) svc.delete('networks')
		else svc.set('networks', kept.map((item) => item?.value ?? item))
		return
	}
	if (YAML.isMap(nets)) {
		nets.delete('lan')
		if (!nets.items.length) svc.delete('networks')
	}
}
export function rewriteAppLanCompose(text, {appId, lanIdentity = false, macvlan = '', iface = '', webService = null, serverHost = os.hostname(), lanName = ''} = {}) {
	const doc = YAML.parseDocument(String(text ?? ''))
	if (doc.errors.length) throw doc.errors[0]
	const services = doc.get('services')
	if (!YAML.isMap(services)) return String(text ?? '')
	const hostServices = services.items.filter((pair) => YAML.isMap(pair.value) && serviceHostNetwork(pair.value))
	const guestHost = lanIdentityWanted(lanIdentity) ? chosenAppLanName(appId, lanName, serverHost) : appLanHostname(appId, serverHost)
	if (!lanIdentityWanted(lanIdentity)) {
		for (const pair of hostServices) {
			const current = String(pair.value.get('hostname') ?? '')
			if (!current || hostnameTaken(current, serverHost)) pair.value.set('hostname', guestHost)
		}
		return emitCompose(doc)
	}
	const dev = macvlan || macvlanName(appId)
	const lanNames = hostServices.length ? hostServices.map(pairKey) : [webServiceName(services, webService)].filter(Boolean)
	for (const pair of services.items) {
		if (!YAML.isMap(pair.value)) continue
		const name = pairKey(pair)
		if (serviceHostNetwork(pair.value)) pair.value.delete('network_mode')
		if (!lanNames.includes(name)) continue
		pair.value.set('hostname', guestHost)
		if (!pair.value.get('container_name')) pair.value.set('container_name', `${appId}_${name}_1`)
	}
	for (const pair of services.items) {
		if (!YAML.isMap(pair.value)) continue
		dropLanNetwork(pair.value)
	}
	const existing = doc.get('networks')
	if (YAML.isMap(existing)) {
		existing.delete('lan')
		if (!existing.items.length) doc.delete('networks')
	}
	return emitCompose(doc)
}

function rootlessSocketPath() {
	const host = process.env.DOCKER_HOST ?? `unix://${process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid?.() ?? 1000}`}/podman/podman.sock`
	return String(host).replace(/^unix:\/\//, '')
}
function forwardHome(home) {
	if (typeof home !== 'string' || !home.startsWith('/') || home.includes('\0')) return os.homedir()
	const base = resolve(home).replace(/\/+$/, '')
	if (!base || base === '/' || ['/etc', '/usr', '/var', '/run', '/bin', '/home'].includes(base)) return os.homedir()
	return base
}
function forwardDataRoot(dataDir, home) {
	if (typeof dataDir === 'string' && dataDir.startsWith('/') && !dataDir.includes('\0')) {
		const root = resolve(dataDir)
		if (root !== '/' && !['/etc', '/usr', '/var', '/run', '/bin', '/home'].includes(root)) return root
	}
	return join(home, '.local', 'share', 'omarchy')
}
function placedFolderOk(path, home) {
	if (!folderAllowed(path, home)) return false
	let probe = path
	for (;;) {
		try {
			lstatSync(probe)
			break
		} catch {
			const parent = probe.slice(0, probe.lastIndexOf('/')) || '/'
			if (parent === probe) break
			probe = parent
		}
	}
	let real = probe
	try {
		real = realpathSync(probe)
	} catch {
		real = probe
	}
	if (real === probe) return true
	const combined = `${real}${path.slice(probe.length)}`.replace(/\/+$/, '') || '/'
	return folderAllowed(combined, home)
}
function assertForwardPerms(text, where, {grant, publish, label}) {
	const perms = appPermissions(text, where)
	if (publish && !perms.some((p) => p.id === 'publish')) perms.push({id: 'publish', ...PERMISSIONS.publish, what: []})
	const refused = perms.find((p) => p.id === 'refused')
	if (refused) throw new RpcError('FORBIDDEN', `${label} asks for folders this server never gives an app: ${refused.what.join(', ')}.`)
	const missing = perms.map((p) => p.id).filter((p) => !grant.has(p))
	if (missing.length) throw new RpcError('PRECONDITION_FAILED', `Installing needs your permission: ${missing.map((p) => PERMISSIONS[p].label.toLowerCase()).join(', ')}.`)
	return perms
}
export function gateForwardedCompose(appId, text, options = {}) {
	const id = String(appId ?? '')
	if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,64}$/.test(id) || id.includes('..')) throw new RpcError('BAD_REQUEST', 'Unknown app')
	const label = String(options.name || id).slice(0, 80) || id
	const body = String(text ?? '')
	if (!body || body.length > 200_000 || body.includes('\0')) throw new RpcError('PRECONDITION_FAILED', `${label} has no compose file this computer can install.`)
	const dotenvText = typeof options.dotenv === 'string' ? options.dotenv : ''
	if (dotenvText.length > 200_000 || dotenvText.includes('\0')) throw new RpcError('PRECONDITION_FAILED', `${label} has no compose file this computer can install.`)
	const home = forwardHome(options.home)
	const root = forwardDataRoot(options.dataDir, home)
	const dir = join(root, 'apps', 'installed', id)
	const sharedRoot = join(root, 'apps', 'shared-root')
	const grant = new Set((Array.isArray(options.grant) ? options.grant : []).map(String))
	const extra = {}
	if (options.env && typeof options.env === 'object' && !Array.isArray(options.env)) {
		for (const [k, v] of Object.entries(options.env)) {
			if (typeof v !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) continue
			if (v.length > 8000 || v.includes('\0')) throw new RpcError('PRECONDITION_FAILED', `${label} has no compose file this computer can install.`)
			extra[k] = v
		}
	}
	const folderEnv = {}
	const folderIds = [...(Array.isArray(options.folderIds) ? options.folderIds : []), ...(options.folders && typeof options.folders === 'object' && !Array.isArray(options.folders) ? Object.keys(options.folders) : [])]
	for (const fid of folderIds) {
		if (typeof fid !== 'string' || !/^[a-z][a-z0-9_]{0,30}$/.test(fid)) continue
		const chosen = options.folders && typeof options.folders === 'object' ? options.folders[fid] : undefined
		if (typeof chosen === 'string') {
			const path = chosen.replace(/\/+$/, '')
			if (!placedFolderOk(path, home)) throw new RpcError('BAD_REQUEST', `${label} can’t use ${path}: pick a folder inside your home folder (not a hidden one).`)
			folderEnv[folderVar(fid)] = path
		} else if (!folderEnv[folderVar(fid)]) folderEnv[folderVar(fid)] = join(dir, 'folders', fid)
	}
	const sock = rootlessSocketPath()
	const fixed = {
		HOME: home,
		APP_DATA_DIR: dir,
		APP_DATA_ROOT: dir,
		APP_ID: id,
		DOCKER_SOCKET: sock,
		UMBREL_ROOT: sharedRoot,
		...resolveLibraryEnv(home, dir, options.libraries),
		...folderEnv,
	}
	const merged = {...expandDotEnv(parseDotEnv(dotenvText), {...process.env, ...extra, ...fixed}), ...process.env, ...extra, ...fixed}
	const ask = Object.values(options.libraries ?? {}).filter((p) => typeof p === 'string' && p.startsWith('/') && !homeBases(home).some((b) => p === b || p.startsWith(`${b}/`)) && !p.startsWith(`${dir}/`)).map((p) => p.replace(/\/+$/, ''))
	const allowed = [dir, sharedRoot, ...Object.values(USER_DIRS).map((d) => join(home, d)), ...Object.values(folderEnv), ...ask]
	const where = {
		home,
		cwd: dir,
		expand: (v) => expandVars(String(v), merged).replace(/^\.(?=\/|$)/, dir).replace(/^~(?=\/|$)/, home),
		allowed,
		...(ask.length ? {ask} : {}),
	}
	const publish = options.publish === true
	assertForwardPerms(body, where, {grant, publish, label})
	if (options.lanIdentity === true) return body
	return rewriteAppLanCompose(body, {appId: id, lanIdentity: false, serverHost: options.serverHost || os.hostname()})
}

export function readinessOf({probe, container = 'running', runningForMs = Infinity, graceMs = 120_000, gatewayOpen = true}) {
	if (probe.result === 'no-web') return 'no-web'
	const answered = probe.result === 'answered'
	if (answered && (probe.status ?? 500) < 500) return gatewayOpen ? 'ready' : 'gateway-down'
	if (container === 'stopped') return 'stopped'
	if (runningForMs < graceMs) return 'starting'
	if (answered) return gatewayOpen ? 'ready' : 'gateway-down'
	return 'unreachable'
}

export async function podmanHealth(run, env, home) {
	const storageHelp = (where) =>
		`Podman’s storage still belongs to ${where}, not to ${home}, so it won’t start (this happens after renaming the user or restoring another machine’s home folder). Move ~/.local/share/containers aside, or run “podman system reset”, then reinstall your apps.`
	try {
		const res = await run('podman', ['info', '--format', 'json'], {env, timeout: 30_000})
		let info = null
		try {
			info = JSON.parse(typeof res === 'string' ? res : (res?.stdout ?? ''))
		} catch {
		}
		const root = String(info?.store?.graphRoot ?? '')
		if (root && root.startsWith('/home/') && !root.startsWith(home + '/')) return {ok: false, message: storageHelp(root.replace(/\/\.local\/share\/containers\/storage$/, ''))}
		return {ok: true}
	} catch (e) {
		const text = `${e.stderr ?? ''} ${e.message ?? ''}`
		const other = /(\/home\/[^/\s"']+)\/\.local\/share\/containers/.exec(text)?.[1]
		if (e.code === 'ENOENT') return {ok: false, message: 'Apps need Podman. Run the installer again to add it.'}
		if ((other && other !== home) || /does not match our (static|graph|run|tmp) dir/i.test(text)) return {ok: false, message: storageHelp(other && other !== home ? other : 'another user')}
		return {ok: false, message: `Podman didn’t start: ${text.replace(/^\s*(podman:\s*)?(Error:\s*)?/i, '').trim().split('\n').slice(-1)[0].slice(0, 300)}`}
	}
}

export function createApps({dataDir, home = os.homedir(), webPort = 7780, run = execP, gatewayHost = '0.0.0.0', allowFileStores = false, firewall = null, defaultStores = DEFAULT_STORES, tlsDir = join(dataDir, 'tls'), secure = tlsContext({dir: tlsDir, lazy: true}), startGraceMs = 120_000, systemApps = null, deviceExists = exists, forwardInstall = null, remoteApps = async () => [], callAgent = null, appHost = async () => null, rememberRemoteApp = async () => {}, forgetRemoteApp = async () => {}, openAppRelay = async () => { throw new RpcError('PRECONDITION_FAILED', 'That computer can’t open this page yet.') }, noteRemoteView = async () => {}, oidc = null, getTailscaleStatus = null, usbReleased = null, healEveryMs = 60_000, tlsOn = null, isOwner = () => true, resourceGate = null}) {
	const base = join(dataDir, 'apps')
	const storesDir = join(base, 'stores')
	const installedDir = join(base, 'installed')
	const stateFile = join(base, 'apps.json')
	const askpassFile = join(base, 'git-askpass')
	const pendingStoreAuth = new Map()
	const engineEnv = {DOCKER_HOST: process.env.DOCKER_HOST ?? `unix://${process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid?.() ?? 1000}`}/podman/podman.sock`}

	let state = {stores: [], apps: [], recent: []}
	let stateDamaged = false
	let secret
	let publishToken = ''
	let publishServer = null
	const publishSock = join(base, 'publish.sock')
	const publishTokenFile = join(base, 'publish.token')
	const busy = new Map()
	const oidcRuntimeVars = new Map()
	const lock = createKeyedLock()
	let uninstallQueue = Promise.resolve()
	const afterUninstalls = (fn) => {
		const run = uninstallQueue.then(fn, fn)
		uninstallQueue = run.then(() => {}, () => {})
		return run
	}
	let statesCache = new Map(), statesAt = 0, statesInFlight = null
	const busyDelete = busy.delete.bind(busy)
	busy.delete = (id) => (statesAt = 0, busyDelete(id))
	const gateways = new Map()
	let closed = false
	const tickets = new Map()
	let registryCache = null
	let registryGen = 0
	let registryFlightGen = 0
	let registryWarm = null

	run('systemctl', ['--user', 'enable', 'podman-restart.service'], {timeout: 20_000}).catch(() => {})
	const ready = (async () => {
		await mkdir(storesDir, {recursive: true, mode: 0o700})
		await mkdir(installedDir, {recursive: true, mode: 0o700})
		await writeAskpass(askpassFile)
		let text = null
		try {
			text = await readFile(stateFile, 'utf8')
		} catch (error) {
			if (error.code !== 'ENOENT') stateDamaged = true
		}
		if (text !== null && !stateDamaged) {
			let data
			try {
				data = JSON.parse(text)
			} catch {
				data = undefined
			}
			const plain = (v) => !!v && typeof v === 'object' && !Array.isArray(v)
			const ok =
				plain(data) &&
				Array.isArray(data.apps) &&
				data.apps.every(plain) &&
				Array.isArray(data.stores) &&
				data.stores.every((s) => plain(s) && typeof s.url === 'string') &&
				(data.recent === undefined || Array.isArray(data.recent))
			if (ok) {
				state = {...state, ...data, recent: Array.isArray(data.recent) ? data.recent : []}
				for (const a of state.apps) {
					if (typeof a.path !== 'string') continue
					const path = appPath(a.path)
					if (path !== a.path) a.path = path
				}
			}
			else stateDamaged = true
		}
		if (stateDamaged) console.error('[omarchyd] couldn’t load apps.json; leaving it unchanged')
		const sf = join(base, 'secret')
		try {
			secret = await readFile(sf)
		} catch {
			secret = randomBytes(32)
			await writeFile(sf, secret, {mode: 0o600})
		}
		if (stateDamaged) return
		await chmod(base, 0o700).catch(() => {})
		try {
			publishToken = (await readFile(publishTokenFile, 'utf8')).trim()
			if (!publishToken) throw new Error('empty')
		} catch {
			publishToken = randomBytes(32).toString('base64url')
			await writeFile(publishTokenFile, `${publishToken}\n`, {mode: 0o644})
		}
		await chmod(publishTokenFile, 0o644).catch(() => {})
		await rm(publishSock, {force: true}).catch(() => {})
		publishServer = http.createServer(async (req, res) => {
			const url = new URL(req.url ?? '/', 'http://localhost')
			if (req.method !== 'POST' || !PUBLISH_RPC.has(url.pathname)) {
				sendError(res, new RpcError('NOT_FOUND', 'This socket only publishes and unpublishes apps'))
				return
			}
			await handleRpc(req, res, url, {'apps.publish': {kind: 'mutation', run: publish}, 'apps.unpublish': {kind: 'mutation', run: unpublish}}, authenticatePublish)
		})
		await new Promise((resolve, reject) => {
			publishServer.once('error', reject)
			publishServer.listen(publishSock, resolve)
		})
		publishServer.unref()
		await chmod(publishSock, 0o666).catch(() => {})
		if (!state.defaultsAdded) {
			for (const d of defaultStores) if (!state.stores.some((x) => x.url.toLowerCase() === d.url.toLowerCase())) state.stores.push({url: d.url, ...(d.name ? {name: d.name} : {}), syncedAt: 0})
			state.defaultsAdded = true
			await save()
		}
		if (!state.storesMoved) {
			let moved = false
			for (const s of [...state.stores]) {
				const next = movedGithubUrl(s.url)
				if (!next) continue
				moved = true
				const oldUrl = s.url
				if (state.stores.some((x) => x !== s && x.url.toLowerCase() === next.toLowerCase())) state.stores = state.stores.filter((x) => x !== s)
				else {
					s.url = next
					s.syncedAt = 0
					delete s.meta
				}
				await rm(storeDir(oldUrl), {recursive: true, force: true}).catch(() => {})
				for (const a of state.apps) if (a.store?.toLowerCase() === oldUrl.toLowerCase()) a.store = next
			}
			state.storesMoved = true
			if (moved) await save()
		}
		if (!state.umbrelStoreRemoved) {
			const old = state.stores.filter((x) => /github\.com\/getumbrel\/umbrel-apps(\.git)?$/i.test(x.url))
			for (const x of old) await rm(storeDir(x.url), {recursive: true, force: true}).catch(() => {})
			state.stores = state.stores.filter((x) => !old.includes(x))
			for (const d of defaultStores) if (!state.stores.some((x) => x.url.toLowerCase() === d.url.toLowerCase())) state.stores.unshift({url: d.url, syncedAt: 0})
			state.umbrelStoreRemoved = true
			await save()
		}
		const localDefault = defaultStores.find((d) => /^file:\/\//.test(d.url))
		if (localDefault) {
			const localUrl = normalize(localDefault.url)
			let changed = false
			for (const s of state.stores) {
				if (isGithubAppStore(s.url) || (s.localDefault && s.url.toLowerCase() !== localUrl.toLowerCase())) {
					const oldUrl = s.url
					await rm(storeDir(oldUrl), {recursive: true, force: true}).catch(() => {})
					s.url = localUrl
					s.syncedAt = 0
					s.localDefault = true
					delete s.meta
					for (const a of state.apps) if (a.store?.toLowerCase() === oldUrl.toLowerCase()) a.store = localUrl
					changed = true
				} else if (s.url.toLowerCase() === localUrl.toLowerCase() && !s.localDefault) {
					s.localDefault = true
					changed = true
				}
			}
			for (const a of state.apps) {
				if (!isGithubAppStore(a.store)) continue
				a.store = localUrl
				changed = true
			}
			if (!state.stores.some((s) => s.url.toLowerCase() === localUrl.toLowerCase())) {
				state.stores.unshift({url: localUrl, syncedAt: 0, localDefault: true})
				changed = true
			}
			if (changed) await save()
		} else {
			const githubDefault = defaultStores.find((d) => isGithubAppStore(d.url))
			if (githubDefault) {
				const ghUrl = normalize(githubDefault.url)
				let changed = false
				const keep = []
				for (const s of state.stores) {
					const wasLocal = s.localDefault || (!allowFileStores && /^file:\/\//.test(s.url))
					if (!wasLocal) {
						keep.push(s)
						continue
					}
					const oldUrl = s.url
					await rm(storeDir(oldUrl), {recursive: true, force: true}).catch(() => {})
					for (const a of state.apps) if (a.store?.toLowerCase() === oldUrl.toLowerCase()) a.store = ghUrl
					if (!keep.some((x) => isGithubAppStore(x.url)) && !state.stores.some((x) => x !== s && isGithubAppStore(x.url))) {
						s.url = ghUrl
						s.syncedAt = 0
						delete s.localDefault
						delete s.meta
						keep.push(s)
					}
					changed = true
				}
				if (changed) {
					state.stores = keep
					await save()
				}
			}
		}
		for (const a of state.apps) {
			if (a.state !== 'installing') continue
			if (a.oidc?.enabled) await oidc?.removeAppClient(a.id).catch(() => {})
			Object.assign(a, {state: 'error', error: 'Install was interrupted. Uninstall it and install again.'})
		}
		if ((state.permissionsVersion ?? 1) < 2) {
			for (const a of state.apps) {
				if (!Array.isArray(a.permissions)) continue
				const dir = appDir(a.id)
				const c = await readYaml(dir, ['compose.omarchy.yml', ...COMPOSE_FILES]).catch(() => null)
				if (!c) continue
				const text = await readFile(join(dir, c.name), 'utf8').catch(() => '')
				const files = await composeFileMap(dir)
				const ids = appPermissions(text, {...whereFor(a), files}).map((p) => p.id).filter((id) => id !== 'refused')
				a.permissions = [...new Set([...a.permissions, ...ids])]
			}
			state.permissionsVersion = 2
			await save()
		}
		let claimed = false
		for (const a of state.apps) {
			if (a.system || a.state === 'error') continue
			const previousDirs = a.dataDirs
			const previousUsers = a.userDirs
			try {
				const text = await readFile(join(appDir(a.id), 'compose.omarchy.yml'), 'utf8').catch(() => '')
				if (!text) continue
				const had = new Set(a.dataDirs ?? [])
				await createBindSources(a, text)
				const fresh = (a.dataDirs ?? []).filter((d) => !had.has(d))
				if (!fresh.length) continue
				await prepareOwnership({...a, dataDirs: fresh, userDirs: []})
				claimed = true
			} catch (e) {
				a.dataDirs = previousDirs
				a.userDirs = previousUsers
				console.error('[omarchyd] ownership', a.id, e.message)
			}
		}
		if (claimed) await save()
		let portsFilled = false
		for (const a of state.apps) {
			if (a.system || a.state === 'error' || a.port) continue
			const listed = await webFromListing(appDir(a.id))
			if (!listed?.port) continue
			a.port = listed.port
			if (!a.path && listed.path) a.path = listed.path
			const composeText = await readFile(join(appDir(a.id), 'compose.omarchy.yml'), 'utf8').catch(() => '')
			if (hostNetwork(composeText)) delete a.internalPort
			portsFilled = true
		}
		for (const a of state.apps) if (a.system && a.state !== 'error') systemApps?.resume(a)
		let gatewayChanged = false
		for (const a of state.apps) {
			if (!a.port || a.state === 'error') continue
			const before = a.viewPort
			await openGateways(a).catch((e) => console.error('[omarchyd] gateway', a.id, e.message))
			if (a.viewPort !== before) gatewayChanged = true
		}
		if (portsFilled || gatewayChanged) await save()
		await syncRemoteViews(await remoteApps().catch(() => [])).catch((error) => console.error('[omarchyd] remote page', error?.message ?? error))
	})()
	const save = () => (stateDamaged ? Promise.reject(new RpcError('PRECONDITION_FAILED', 'apps.json is damaged and was left unchanged.')) : writeAtomic(stateFile, () => JSON.stringify(state)))
	const positivePort = (value) => {
		const port = Number(value)
		return Number.isInteger(port) && port > 0 && port < 65536 ? port : 0
	}
	const hostNetwork = (text) => /(^|\n)\s*network_mode:\s*['"]?host['"]?\s*($|\n)/.test(String(text ?? ''))
	const lanHelper = (verb, args) => run('sudo', ['-n', LAN_HELPER, verb, ...args])
	async function hostLan(input) {
		await ready
		const hostId = String(input?.hostId ?? '').trim()
		if (!hostId || hostId === 'server') {
			let wiredLan = false
			try {
				wiredLan = (await currentLanLink()).ok === true
			} catch {
				wiredLan = false
			}
			return {wiredLan}
		}
		if (!/^[0-9a-f]{12}$/.test(hostId)) throw new RpcError('BAD_REQUEST', 'That computer isn’t valid.')
		const host = await appHost(hostId).catch(() => null)
		if (!host) throw new RpcError('NOT_FOUND', 'That computer isn’t joined to this server')
		if (host.guestOf || host.container) return {wiredLan: false}
		if (!host.online) throw new RpcError('PRECONDITION_FAILED', `${host.name || 'That computer'} is offline right now`)
		if (typeof callAgent !== 'function') throw new RpcError('PRECONDITION_FAILED', 'Joined computers aren’t ready yet.')
		const raw = await callAgent(hostId, 'lan-link', {}, 30_000)
		return {wiredLan: raw?.wiredLan === true}
	}
	async function currentLanLink() {
		let route = ''
		try {
			route = String(await run('ip', ['-o', 'route', 'show', 'default']))
		} catch {
			return {ok: false, reason: WIRED_NEEDED}
		}
		const iface = /^default\b.*\bdev\s+(\S+)/m.exec(route)?.[1]
		if (!iface) return {ok: false, reason: WIRED_NEEDED}
		let links
		try {
			links = JSON.parse(await run('ip', ['-j', 'link', 'show', 'dev', iface]))
		} catch {
			return {ok: false, reason: WIRED_NEEDED}
		}
		const link = Array.isArray(links) ? links.find((row) => row?.ifname === iface) ?? links[0] : null
		const type = link?.link_type === 'ether' ? 1 : Number(link?.type) || 0
		let wireless = false
		try {
			wireless = /\bwifi\b/i.test(String(await run('ip', ['-d', 'link', 'show', 'dev', iface])))
		} catch {
			wireless = false
		}
		if (!wireless) {
			try {
				await run('ls', [`/sys/class/net/${iface}/wireless`])
				wireless = true
			} catch {
				wireless = false
			}
		}
		if (!wireless) {
			try {
				const info = String(await run('iw', ['dev', iface, 'info']))
				wireless = /^\s*Interface\s+\S+/m.test(info) || /\btype\s+(managed|AP|IBSS|mesh point)\b/.test(info)
			} catch {
				wireless = false
			}
		}
		return ethernetLanLink({iface, type, wireless})
	}
	function publishedLanName(app, host) {
		return app?.lanName || appLanHostname(app?.id, host)
	}
	function listedLanName(app) {
		const host = String(app?.lanName || '')
		if (host.endsWith('.local')) return host
		return `${host || appLanHostname(app?.id)}.local`
	}
	const reservedLanNames = new Map()
	function lanNameTaken(name, exceptId) {
		const reserved = reservedLanNames.get(name)
		if (reserved && reserved !== exceptId) return true
		return state.apps.some((app) => app.id !== exceptId && lanIdentityWanted(app.lanIdentity) && publishedLanName(app) === name)
	}
	function assertChosenLanName(appId, lanName, exceptId = appId) {
		const chosen = chosenAppLanName(appId, lanName)
		if (hostnameTaken(chosen, os.hostname())) throw new RpcError('PRECONDITION_FAILED', LAN_NAME_TAKEN)
		if (lanNameTaken(chosen, exceptId)) throw new RpcError('PRECONDITION_FAILED', LAN_NAME_USED)
		return chosen
	}
	function releaseLanName(appId, name) {
		if (name && reservedLanNames.get(name) === appId) reservedLanNames.delete(name)
	}
	async function claimChosenLanName(appId, lanName, exceptId = appId) {
		return lock('app-lan-names', async () => {
			const chosen = assertChosenLanName(appId, lanName, exceptId)
			reservedLanNames.set(chosen, exceptId)
			return chosen
		})
	}
	async function assertAppLanIdentity(appId, appName) {
		const link = await currentLanLink()
		if (!link.ok) throw new RpcError('PRECONDITION_FAILED', link.reason)
		return link
	}
	async function ensureAppMacvlan(app) {
		if (!lanIdentityWanted(app?.lanIdentity)) return ''
		const link = await currentLanLink()
		if (!link.ok) throw new RpcError('PRECONDITION_FAILED', link.reason)
		const dev = app.lanMacvlan || macvlanName(app.id)
		await lanHelper('lan-macvlan-add', [link.iface, dev])
		app.lanMacvlan = dev
		return dev
	}
	function lanWebService(app, text) {
		const doc = YAML.parse(String(text ?? '')) ?? {}
		const services = doc.services && typeof doc.services === 'object' ? doc.services : {}
		const names = Object.keys(services)
		return app?.lanWeb && names.includes(app.lanWeb) ? app.lanWeb : names.includes('web') ? 'web' : names.length === 1 ? names[0] : names.find((name) => services[name]?.ports) || names[0]
	}
	function composeLanHostname(app, text) {
		const doc = YAML.parse(String(text ?? '')) ?? {}
		const services = doc.services && typeof doc.services === 'object' ? doc.services : {}
		return String(services[lanWebService(app, text)]?.hostname || '')
	}
	function lanWebContainer(app, text) {
		const doc = YAML.parse(String(text ?? '')) ?? {}
		const services = doc.services && typeof doc.services === 'object' ? doc.services : {}
		const wanted = lanWebService(app, text)
		return String(services[wanted]?.container_name || `${app.id}_${wanted}_1`)
	}
	async function attachAppMacvlan(app) {
		if (!lanIdentityWanted(app?.lanIdentity)) return
		const text = await readFile(join(appDir(app.id), 'compose.omarchy.yml'), 'utf8').catch(() => '')
		const container = lanWebContainer(app, text)
		const pid = String(await run('podman', ['inspect', '--format', '{{.State.Pid}}', container], {env: engineEnv})).trim()
		if (!/^[1-9][0-9]{0,9}$/.test(pid)) throw new RpcError('BAD_GATEWAY', `${app.name ?? app.id} isn’t running, so it can’t take a LAN address.`)
		await lanHelper('lan-macvlan-attach', [app.lanMacvlan || macvlanName(app.id), pid])
	}
	async function appLanIpv4(app) {
		if (!lanIdentityWanted(app?.lanIdentity)) return ''
		const text = await readFile(join(appDir(app.id), 'compose.omarchy.yml'), 'utf8').catch(() => '')
		const container = lanWebContainer(app, text)
		const dev = app.lanMacvlan || macvlanName(app.id)
		try {
			const out = String(await run('podman', ['exec', container, 'ip', '-4', '-o', 'addr', 'show', 'dev', dev], {env: engineEnv}))
			return /\binet\s+(\d{1,3}(?:\.\d{1,3}){3})\b/.exec(out)?.[1] ?? ''
		} catch {
			return ''
		}
	}
	async function dropAppMacvlan(app) {
		if (!app?.lanIdentity && !app?.lanMacvlan) return
		await lanHelper('lan-macvlan-del', [app.lanMacvlan || macvlanName(app.id)]).catch(() => {})
	}
	async function protectInstalledAppLan(app) {
		if (!app || app.system) return false
		const path = join(appDir(app.id), 'compose.omarchy.yml')
		const text = await readFile(path, 'utf8').catch(() => '')
		if (!text) return false
		if (lanIdentityWanted(app.lanIdentity)) {
			const next = rewriteAppLanCompose(text, {appId: app.id, lanIdentity: true, macvlan: app.lanMacvlan || macvlanName(app.id), webService: app.lanWeb || null, lanName: app.lanName || ''})
			if (next !== text) await writeFile(path, next, {mode: 0o600})
			return next !== text
		}
		if (!hostNetwork(text)) return false
		const next = rewriteAppLanCompose(text, {appId: app.id, lanIdentity: false})
		if (next !== text) await writeFile(path, next, {mode: 0o600})
		return next !== text
	}
	async function restoreAppLan(app) {
		if (!app || app.system || app.state === 'error') return
		const changed = await protectInstalledAppLan(app)
		const running = (await liveState(app)) === 'running'
		if (running && changed) await compose(app, 'up', '-d', '--force-recreate')
	}
	async function attachRunningLanApp(app) {
		if (!app || app.system || app.state === 'error' || !lanIdentityWanted(app.lanIdentity)) return true
		if ((await liveState(app)) !== 'running') return false
		await ensureAppMacvlan(app)
		await attachAppMacvlan(app)
		return true
	}
	async function retryAppLanAttach() {
		const end = Date.now() + 120_000
		const done = new Set()
		while (!closed && Date.now() < end) {
			let pending = false
			for (const app of state.apps) {
				if (closed) return
				if (done.has(app.id)) continue
				try {
					if (await attachRunningLanApp(app)) done.add(app.id)
					else pending = true
				} catch (error) {
					pending = true
					console.error('[omarchyd] lan boot', app.id, error?.message ?? error)
				}
			}
			if (!pending) return
			await new Promise((resolve) => {
				const timer = setTimeout(resolve, 250)
				timer.unref?.()
			})
		}
	}
	async function restoreAppLanAfterBoot() {
		for (const app of state.apps) {
			try {
				await restoreAppLan(app)
			} catch (error) {
				console.error('[omarchyd] lan boot', app.id, error?.message ?? error)
			}
		}
		void retryAppLanAttach()
	}
	async function lanMetaFromMove(record, dir) {
		let meta = null
		try {
			meta = JSON.parse(await readFile(join(dir, 'lan.json'), 'utf8'))
		} catch {}
		if (lanIdentityWanted(record?.lanIdentity)) {
			const lanName = record.lanName || meta?.lanName
			return lanName ? {...record, lanName} : record
		}
		if (lanIdentityWanted(meta?.lanIdentity)) return meta
		return null
	}
	async function webFromListing(dir) {
		const file = await readYaml(dir, APP_FILES).catch(() => null)
		const data = file?.data
		if (!data || typeof data !== 'object') return null
		const port = positivePort(data.port) || positivePort(data.web?.port)
		if (!port) return null
		return {port, path: typeof data.path === 'string' ? data.path : '', requiresHttps: data.requiresHttps === true, internalHttps: data.web?.https === true}
	}
	const appDir = (id) => join(installedDir, id)
	const project = (id) => `omarchy-${id}`

	const sign = (body) => createHmac('sha256', secret).update(body).digest('base64url')
	function issueSession(userId) {
		const body = Buffer.from(JSON.stringify({u: userId, e: Date.now() + SESSION_DAYS * 86_400_000, g: state.passGen?.[userId] ?? 0})).toString('base64url')
		return `v1.${body}.${sign(body)}`
	}
	function checkSession(token) {
		const [v, body, mac] = String(token ?? '').split('.')
		if (v !== 'v1' || !body || !mac) return null
		const want = Buffer.from(sign(body))
		const got = Buffer.from(mac)
		if (want.length !== got.length || !timingSafeEqual(want, got)) return null
		try {
			const p = JSON.parse(Buffer.from(body, 'base64url').toString())
			return p.e > Date.now() && (p.g ?? 0) === (state.passGen?.[p.u] ?? 0) ? p : null
		} catch {
			return null
		}
	}
	const sessionIsSecure = (req) => deploymentHttps(req, {tlsOn: (tlsOn ? tlsOn() : false) || secure.policy?.()?.alwaysHttps === true})
	const sessionCookie = (token, req) => appSessionCookie(token, {name: APP_COOKIE, maxAge: SESSION_DAYS * 86_400, secure: sessionIsSecure(req)})

	function forwardHeaders(req) {
		const h = {...req.headers}
		const cookies = (h.cookie ?? '')
			.split(';')
			.map((c) => c.trim())
			.filter((c) => c && !OWN_COOKIE.test(c.slice(0, c.indexOf('=') >>> 0)))
		if (cookies.length) h.cookie = cookies.join('; ')
		else delete h.cookie
		h['x-forwarded-for'] = req.socket.remoteAddress ?? ''
		h['x-forwarded-proto'] = req.socket.encrypted ? 'https' : 'http'
		h['x-forwarded-host'] = req.headers.host ?? ''
		return h
	}
	const hostOnly = (req) => {
		const h = req.headers.host ?? 'localhost'
		return h.startsWith('[') ? h.slice(0, h.indexOf(']') + 1) : h.split(':')[0]
	}
	const frameable = (headers, host) => {
		const out = {...headers}
		delete out['x-frame-options']
		const allow = `frame-ancestors 'self' http://${host}:${webPort} https://${host}:${webPort}`
		const csp = []
			.concat(out['content-security-policy'] ?? [])
			.map((v) =>
				String(v)
					.split(';')
					.map((d) => d.trim())
					.filter((d) => d && !/^frame-ancestors\b/i.test(d))
					.join('; '),
			)
			.filter(Boolean)
		out['content-security-policy'] = csp.length ? [`${csp[0]}; ${allow}`, ...csp.slice(1)] : allow
		return out
	}
	const safePath = (p) => (typeof p === 'string' && p.startsWith('/') && !p.startsWith('//') ? p : '/')

	const gatewayKey = (id, view) => (view ? `${id}:view` : id)
	function dropGateway(front, server) {
		front?.destroyConnections?.()
		front?.close()
		server?.closeAllConnections?.()
		server?.close()
	}
	async function openGateway(app, {view = false, upstreamPort = 0, key = ''} = {}) {
		const gateKey = key || gatewayKey(app.id, view)
		if (closed || gateways.has(gateKey)) return
		const listenPort = view ? app.viewPort : app.port
		const target = upstreamPort || (view ? app.port : app.internalPort)
		const headersFor = (req) => {
			const h = forwardHeaders(req)
			delete h['x-omarchy-gateway']
			if (view) {
				for (const k of Object.keys(h)) if (k.startsWith('x-forwarded-')) delete h[k]
			} else h['x-omarchy-gateway'] = deriveEntropy(`app-${app.id}-gateway`)
			return h
		}
		const server = http.createServer((req, res) => {
			const url = new URL(req.url ?? '/', 'http://x')
			if (wantsUpgrade(req, secure.policy?.(), secure.get())) {
				res.writeHead(308, {location: `https://${hostOnly(req)}:${listenPort}${safePath(req.url)}`, 'cache-control': 'no-store'})
				return res.end()
			}
			if (url.pathname === '/__omarchy/enter') {
				const t = tickets.get(url.searchParams.get('t') ?? '')
				tickets.delete(url.searchParams.get('t') ?? '')
				if (!t || t.exp < Date.now() || t.appId !== app.id) {
					res.writeHead(403, {'content-type': 'text/plain'})
					return res.end('This link has expired. Open the app again from My Own Data Center.')
				}
				res.writeHead(302, {'set-cookie': sessionCookie(issueSession(t.userId), req), location: safePath(url.searchParams.get('r')), 'cache-control': 'no-store'})
				return res.end()
			}
			if (!checkSession(parseCookies(req.headers.cookie)[APP_COOKIE])) {
				const back = `${req.socket.encrypted ? 'https' : 'http'}://${hostOnly(req)}:${webPort}/api/app-enter?app=${encodeURIComponent(app.id)}&r=${encodeURIComponent(safePath(req.url))}${view ? '&view=1' : ''}`
				res.writeHead(302, {location: back, 'cache-control': 'no-store'})
				return res.end()
			}
			const upstreamHttps = !view && app.internalHttps
			const up = (upstreamHttps ? https : http).request({host: '127.0.0.1', port: target, method: req.method, path: req.url, headers: headersFor(req), timeout: 120_000, ...(upstreamHttps ? {rejectUnauthorized: false} : {})}, (r) => {
				up.setTimeout(0)
				const headers = {...r.headers}
				if (headers['set-cookie']) headers['set-cookie'] = [].concat(headers['set-cookie']).filter((c) => !OWN_COOKIE.test(String(c).trim().split('=')[0]))
				res.writeHead(r.statusCode ?? 502, frameable(headers, hostOnly(req)))
				res.on('finish', () => {
					if (key.startsWith('remote:')) return
					noteAppRequest({appId: app.id, appName: app.name || app.id, at: Date.now()})
				})
				r.pipe(res)
			})
			up.on('timeout', () => up.destroy(new Error('timeout')))
			linkProxy(req, res, up)
			up.on('error', () => {
				if (res.headersSent) return
				res.writeHead(502, {'content-type': 'text/plain; charset=utf-8'})
				res.end(`${app.name ?? app.id} isn’t answering yet. If it just started, give it a moment.`)
			})
			req.pipe(up)
		})
		server.on('upgrade', (req, socket, head) => {
			if (!checkSession(parseCookies(req.headers.cookie)[APP_COOKIE])) {
				socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
				return
			}
			const onUp = () => {
				const h = headersFor(req)
				const lines = [`${req.method} ${req.url} HTTP/1.1`, ...Object.entries(h).flatMap(([k, v]) => (Array.isArray(v) ? v.map((x) => `${k}: ${x}`) : [`${k}: ${v}`]))]
				up.write(`${lines.join('\r\n')}\r\n\r\n`)
				if (head?.length) up.write(head)
				up.pipe(socket)
				socket.pipe(up)
			}
			const up = !view && app.internalHttps ? tls.connect({host: '127.0.0.1', port: target, rejectUnauthorized: false}, onUp) : net.connect(target, '127.0.0.1', onUp)
			up.on('error', () => socket.destroy())
			socket.on('error', () => up.destroy())
		})
		await secure.start()
		if (closed) return
		const front = dualProtocolServer(server, secure.get)
		try {
			await new Promise((resolve, reject) => {
				front.once('error', reject)
				front.listen(listenPort, gatewayHost, resolve)
			})
		} catch (error) {
			dropGateway(front, server)
			throw error
		}
		if (closed) {
			dropGateway(front, server)
			return
		}
		gateways.set(gateKey, {server, front, port: listenPort})
		if (closed) closeGateway(gateKey)
	}
	async function viewPortFor(app, extraTaken = []) {
		const taken = new Set([...state.apps.filter((a) => a.id !== app.id).map((a) => a.viewPort), ...extraTaken])
		const start = parseInt(createHash('sha256').update(app.id).digest('hex').slice(0, 4), 16) % 100
		for (let i = 0; i < 100; i++) {
			const p = 7900 + ((start + i) % 100)
			if (!taken.has(p) && (app.viewPort === p || (await portFree(p)))) return p
		}
		return null
	}
	const exposeOf = (app) => (app?.expose === 'open' ? 'open' : 'local')
	const openFirewall = (port, app) => firewall?.open(port, exposeOf(app))
	async function openGateways(app) {
		for (const p of app.openPorts ?? []) await openFirewall(p, app)
		if (!app.port) return
		if (app.internalPort) {
			delete app.viewPort
			await openGateway(app)
			await openFirewall(app.port, app)
			return
		}
		await openFirewall(app.port, app)
		app.viewPort = app.viewPort ?? (await viewPortFor(app))
		if (!app.viewPort) return
		await openGateway(app, {view: true})
		await openFirewall(app.viewPort, app)
	}
	function closeGateway(id) {
		for (const key of [id, gatewayKey(id, true)]) {
			const g = gateways.get(key)
			if (!g) continue
			dropGateway(g.front, g.server)
			gateways.delete(key)
		}
	}
	function closeRemoteGateway(id) {
		const g = gateways.get(`remote:${id}`)
		if (!g) return
		dropGateway(g.front, g.server)
		gateways.delete(`remote:${id}`)
	}
	const remoteViews = new Map()
	let remoteViewChain = Promise.resolve()
	async function syncRemoteViews(apps) {
		const list = Array.isArray(apps) ? apps : []
		const wanted = new Map()
		for (const app of list) {
			if (!app?.id || !app.computerId || app.computerId === 'server') continue
			const listen = positivePort(app.internalPort) || positivePort(app.port)
			if (!listen) continue
			wanted.set(app.id, {app, listen})
		}
		for (const [id, view] of [...remoteViews]) {
			const next = wanted.get(id)
			if (next && next.app.computerId === view.computerId && next.listen === view.listen && gateways.has(`remote:${id}`)) continue
			view.relay?.close?.()
			closeRemoteGateway(id)
			if (view.viewPort) await firewall?.close(view.viewPort).catch(() => {})
			remoteViews.delete(id)
		}
		for (const [id, {app, listen}] of wanted) {
			const existing = remoteViews.get(id)
			if (existing && gateways.has(`remote:${id}`)) {
				app.viewPort = existing.viewPort
				continue
			}
			let relay = null
			try {
				relay = await openAppRelay(app.computerId, id, listen)
				const stored = positivePort(app.viewPort)
				const others = [...remoteViews.values()].map((view) => view.viewPort)
				const localPorts = state.apps.map((item) => item.viewPort).filter(Boolean)
				let viewPort = stored && !others.includes(stored) && !localPorts.includes(stored) && (await portFree(stored)) ? stored : 0
				if (!viewPort) viewPort = await viewPortFor({id, viewPort: 0}, [...others, ...localPorts, stored].filter(Boolean))
				if (!viewPort) throw new Error('no free port for the page')
				await openGateway({...app, viewPort}, {view: true, upstreamPort: relay.port, key: `remote:${id}`})
				await openFirewall(viewPort, app)
				remoteViews.set(id, {computerId: app.computerId, listen, viewPort, relay, openedAt: Date.now()})
				app.viewPort = viewPort
				if (viewPort !== stored) await noteRemoteView(app.computerId, id, viewPort).catch(() => {})
			} catch (error) {
				relay?.close?.()
				closeRemoteGateway(id)
				console.error('[omarchyd] remote page', id, error?.message ?? error)
			}
		}
		return list
	}
	const queueRemoteViews = (apps) => {
		const run = remoteViewChain.then(() => syncRemoteViews(apps), () => syncRemoteViews(apps))
		remoteViewChain = run.then(() => {}, () => {})
		return run
	}

	const storeDir = (url) => join(storesDir, createHash('sha256').update(url).digest('hex').slice(0, 16))
	const normalize = (url) => String(url ?? '').trim().replace(/\/+$/, '')
	function checkUrl(url) {
		if (/^https:\/\/[\w.-]+(:\d+)?\/[\w.\-~/]+$/.test(url)) return
		if (allowFileStores && /^file:\/\//.test(url)) return
		if (defaultStores.some((d) => /^file:\/\//.test(d.url) && normalize(d.url) === url)) return
		throw new RpcError('BAD_REQUEST', 'Enter the store’s https:// address, e.g. https://github.com/someone/app-store')
	}
	async function loadStore(url) {
		const dir = storeDir(url)
		if (!url.startsWith('local:')) await prepareRuntipiStore(dir, url).catch((e) => console.error(`[omarchyd] ${url}: ${e.message}`))
		let meta = (await readYaml(dir, STORE_FILES).catch(() => null))?.data
		if (!meta || typeof meta !== 'object' || Array.isArray(meta)) meta = null
		const gallery = GALLERIES[url.toLowerCase().replace(/\.git$/, '')] ?? (typeof meta?.gallery === 'string' && /^https:\/\//.test(meta.gallery) ? meta.gallery.replace(/\/+$/, '') : null)
		const apps = []
		const entries = (await readdir(dir, {withFileTypes: true})).filter((e) => e.isDirectory() && !e.name.startsWith('.'))
		const found = (
			await mapPool(entries, LOAD_CONCURRENCY, async (entry) => {
				const appPath = join(dir, entry.name)
				const [m, c, exportsText] = await Promise.all([readYaml(appPath, APP_FILES).catch(() => null), readFirst(appPath, COMPOSE_FILES).catch(() => null), readFile(join(appPath, 'exports.sh'), 'utf8').catch(() => '')])
				const rawId = m?.data?.id
				const id = typeof rawId === 'string' || (typeof rawId === 'number' && Number.isFinite(rawId)) ? String(rawId) : ''
				if (!id || id !== entry.name || !APP_ID.test(id) || !c) return null
				const exported = [...exportsText.matchAll(/\bexport\s+([A-Za-z_][A-Za-z0-9_]*)\b/g)].map((x) => x[1])
				return {a: {...m.data, id}, entry, compose: c.text, exported}
			})
		).filter(Boolean)
		const byId = new Map(found.map((f) => [f.a.id, f]))
		const needsOf = (id, seen = new Set()) => {
			for (const d of stringList(byId.get(id)?.a.dependencies)) {
				if (d === id || seen.has(d)) continue
				seen.add(d)
				needsOf(d, seen)
			}
			return seen
		}
		const neededByOthers = new Set(found.flatMap((f) => stringList(f.a.dependencies)))
		for (const {a, entry, compose, exported} of found) {
			const deps = stringList(a.dependencies)
			const loop = dependencyLoop(a.id, byId)
			const all = [...needsOf(a.id)].filter((d) => d !== a.id)
			const absent = all.filter((d) => !byId.has(d))
			const fromDeps = all.flatMap((d) => byId.get(d)?.exported ?? [])
			const missing = missingVars(compose, [...exported, ...fromDeps])
			const unsupported = loop
				? (deps.includes(a.id) ? 'It depends on itself.' : 'It is part of a dependency loop.')
				: absent.length
					? `Needs ${absent.join(', ')}, which isn’t in this store.`
					: typeof a.unsupported === 'string' && a.unsupported.trim()
						? a.unsupported.trim().slice(0, 300)
						: null
			const needs = loop ? [] : orderNeeds(a.id, byId).filter((d) => d !== a.id)
			const optionalFrom = [...new Set(missing.flatMap((v) => found.filter((f) => f.exported.includes(v)).map((f) => String(f.a.name ?? f.a.id))))]
			const unknown = missing.filter((v) => !found.some((f) => f.exported.includes(v)))
			const caution = optionalFrom.length
				? `Works with ${optionalFrom.join(', ')} too: install ${optionalFrom.length > 1 ? 'them' : 'it'} to use those features.`
				: unknown.length
					? `Some features may not work here: it expects settings this server doesn’t have (${unknown.slice(0, 3).join(', ')}).`
					: null
			const installSize = installSizeOf(a.installSize)
			const media = (f) => (typeof f === 'string' && /^https:\/\//.test(f) ? f : gallery && typeof f === 'string' && /^[\w.-]+$/.test(f) ? `${gallery}/${a.id}/${f}` : null)
			const mcp = parseMcp(a.mcp)
			const manifestOidc = parseManifestOidc(a.oidc)
			const oidcInfo = oidcSummaryForStore(a.id, manifestOidc)
			apps.push({
				id: a.id,
				name: String(a.name ?? a.id),
				tagline: listingText(a.tagline),
				icon: media(a.icon) ?? (gallery ? `${gallery}/${a.id}/icon.svg` : undefined),
				category: listingText(a.category),
				version: a.version !== undefined ? String(a.version) : undefined,
				...(installSize !== undefined ? {installSize} : {}),
				port: Number(a.port) || undefined,
				path: appPath(a.path),
				description: listingText(a.description),
				developer: listingText(a.developer),
				website: listingText(a.website),
				gallery: (Array.isArray(a.gallery) ? a.gallery : []).map(media).filter(Boolean),
				releaseNotes: listingText(a.releaseNotes),
				dependencies: deps,
				...(needs.length ? {needs} : {}),
				...(Array.isArray(a.implements) ? {implements: a.implements.filter((x) => typeof x === 'string')} : {}),
				shared: a.shared === true || deps.length > 0 || neededByOthers.has(a.id) || /ipv4_address/.test(compose),
				defaultUsername: listingText(a.defaultUsername) || undefined,
				defaultPassword: listingText(a.defaultPassword) || undefined,
				deterministicPassword: a.deterministicPassword === true,
				...(a.requiresHttps === true ? {requiresHttps: true} : {}),
				...(Array.isArray(a.openPorts) ? {openPorts: a.openPorts.map(Number).filter((n) => Number.isInteger(n) && n >= 1 && n <= 65535 && n !== 22 && n !== mcp?.port).slice(0, 16)} : {}),
				...(folderChoices(a.folders).length ? {folders: folderChoices(a.folders)} : {}),
				...(a.web && typeof a.web.service === 'string' && Number.isInteger(Number(a.web.port)) ? {web: {service: a.web.service, port: Number(a.web.port), ...(a.web.https === true ? {https: true} : {})}} : {}),
				...(mcp ? {mcp} : {}),
				...(manifestOidc ? {manifestOidc} : {}),
				...(oidcInfo ? {oidc: oidcInfo} : {}),
				...(a.publish === true ? {publish: true} : {}),
				...(unsupported ? {unsupported} : {}),
				...(caution ? {caution} : {}),
				folder: join(dir, entry.name),
				image: mainImage(compose, a.web?.service),
				...(addedAtOf(a.addedAt) ? {addedAt: addedAtOf(a.addedAt)} : {}),
			})
		}
		if (!meta?.id) {
			if (!apps.length) throw new RpcError('BAD_REQUEST', 'That repository isn’t an app store (no apps found in it)')
			const slug = url.replace(/\.git$/, '').split('/').filter(Boolean).slice(-2).join('-').toLowerCase().replace(/[^a-z0-9-]/g, '-')
			const repo = url.replace(/\.git$/, '').split('/').pop() ?? 'store'
			meta = {id: slug, name: repo.replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())}
		}
		const src = storeSource(url)
		if (src.label) meta = {id: `${meta.id}~${src.slug}`, name: `${meta.name ?? meta.id} · ${src.label}`}
		return {url, meta: {id: String(meta.id), name: String(meta.name ?? meta.id)}, apps}
	}
	const syncFlights = new Map()
	async function syncStore(url) {
		const key = url.toLowerCase()
		const inflight = syncFlights.get(key)
		if (inflight) return inflight
		const flight = syncStoreNow(url).finally(() => {
			if (syncFlights.get(key) === flight) syncFlights.delete(key)
		})
		syncFlights.set(key, flight)
		return flight
	}
	function authForStore(url) {
		const key = String(url ?? '').toLowerCase()
		if (pendingStoreAuth.has(key)) return pendingStoreAuth.get(key)
		return storeAuthFromRecord(state.stores.find((s) => s.url.toLowerCase() === key))
	}
	function gitStoreOpts(url, timeout) {
		const env = storeGitEnv(authForStore(url), askpassFile)
		return env ? {timeout, env} : {timeout}
	}
	async function syncStoreNow(url) {
		const dir = storeDir(url)
		const {remote, ref} = storeSource(url)
		if (await exists(join(dir, '.git'))) {
			await run('git', ['-C', dir, 'fetch', '--depth', '1', 'origin', ref], gitStoreOpts(url, 120_000))
			await run('git', ['-C', dir, 'reset', '--hard', 'FETCH_HEAD'], {timeout: 60_000})
			await run('git', ['-C', dir, 'clean', '-fdx'], {timeout: 60_000})
		} else if (ref === 'HEAD') await run('git', ['clone', '--depth', '1', '--', url, dir], gitStoreOpts(url, 120_000))
		else {
			await mkdir(dir, {recursive: true})
			await run('git', ['init', '-q', dir], {timeout: 30_000})
			await run('git', ['-C', dir, 'remote', 'add', 'origin', remote], {timeout: 30_000})
			await run('git', ['-C', dir, 'fetch', '--depth', '1', 'origin', ref], gitStoreOpts(url, 120_000))
			await run('git', ['-C', dir, 'reset', '--hard', 'FETCH_HEAD'], {timeout: 60_000})
		}
	}
	let registryFlight = null
	function dropRegistry() {
		registryGen += 1
		registryCache = null
		registryFlight = null
	}
	async function registry({refresh = false} = {}) {
		await ready
		if (registryFlight && registryFlightGen === registryGen) return registryFlight
		if (registryCache && registryCache.gen === registryGen && !refresh && Date.now() - registryCache.at < 60 * 60_000) return registryCache.list
		const gen = registryGen
		const flight = loadRegistry({refresh, gen}).finally(() => {
			if (registryFlight === flight) registryFlight = null
		})
		registryFlight = flight
		registryFlightGen = gen
		return flight
	}
	async function loadRegistry({refresh = false, gen = registryGen} = {}) {
		const snapshot = [...state.stores]
		const stillAdded = (url) => state.stores.some((x) => x.url.toLowerCase() === url.toLowerCase())
		const list = []
		let dirty = false
		let storeFailed = false
		for (const s of snapshot) {
			if (!stillAdded(s.url)) continue
			if (refresh || Date.now() - (s.syncedAt ?? 0) > 60 * 60_000) {
				try {
					await syncStore(s.url)
					if (!stillAdded(s.url)) {
						await rm(storeDir(s.url), {recursive: true, force: true}).catch(() => {})
						continue
					}
					s.syncedAt = Date.now()
					dirty = true
				} catch (e) {
					if (!stillAdded(s.url)) {
						await rm(storeDir(s.url), {recursive: true, force: true}).catch(() => {})
						continue
					}
					const auth = authForStore(s.url)
					const stderr = redactStoreSecrets(e && typeof e === 'object' && e.stderr != null ? String(e.stderr) : '', auth)
					const line = stderr.split('\n').map((l) => l.trim()).filter(Boolean).at(-1)
						?? redactStoreSecrets(String(e?.message ?? e ?? 'download failed'), auth).split('\n').map((l) => l.trim()).filter(Boolean).at(-1)
						?? 'download failed'
					const failure = new RpcError('BAD_GATEWAY', auth
						? `Couldn't reach ${s.url}. Check the access token.`
						: `Couldn't reach ${s.url}: ${line}`)
					if (refresh || !(await exists(join(storeDir(s.url), '.git')))) throw failure
					storeFailed = true
					console.error(`[omarchyd] ${failure.message}; showing the copy already downloaded`)
				}
			}
			if (!stillAdded(s.url)) continue
			try {
				const loaded = await loadStore(s.url)
				if (!stillAdded(s.url)) continue
				if (s.name) loaded.meta.name = s.name
				const prev = s.meta
				s.meta = loaded.meta
				if (!prev || prev.id !== loaded.meta.id || prev.name !== loaded.meta.name) dirty = true
				list.push(loaded)
			} catch {
				storeFailed = true
			}
		}
		try {
			if ((await readdir(storeDir(COMPOSE_STORE))).length) list.push(await loadStore(COMPOSE_STORE))
		} catch {
		}
		try {
			if ((await readdir(storeDir(IMPORTED_STORE))).length) list.push(await loadStore(IMPORTED_STORE))
		} catch {
		}
		try {
			if ((await readdir(storeDir(PUBLISHED_STORE))).length) list.push(await loadStore(PUBLISHED_STORE))
		} catch {
		}
		if (systemApps) list.unshift({url: BUILTIN_STORE, meta: {id: 'omarchy-server', name: 'MODC'}, apps: systemApps.listings().map((a) => ({...a, path: appPath(a.path)}))})
		const current = list.filter((l) => l.url === BUILTIN_STORE || l.url === IMPORTED_STORE || l.url === COMPOSE_STORE || l.url === PUBLISHED_STORE || stillAdded(l.url))
		for (const app of state.apps) {
			if (app.system) continue
			const src = current.find((l) => !app.store || l.url === app.store)?.apps.find((x) => x.id === app.id) ?? current.flatMap((l) => l.apps).find((x) => x.id === app.id)
			if (!src) continue
			const requiresHttps = !!src.requiresHttps
			const internalHttps = !!src.web?.https
			if (!!app.requiresHttps !== requiresHttps || !!app.internalHttps !== internalHttps) dirty = true
			if (requiresHttps) app.requiresHttps = true
			else delete app.requiresHttps
			if (internalHttps) app.internalHttps = true
			else delete app.internalHttps
		}
		if (dirty) await save()
		if (!storeFailed && gen === registryGen) registryCache = {at: Date.now(), list: current, gen}
		return current
	}
	const findInRegistry = async (id) => {
		const stores = await registry()
		const withStore = (a, st) => (a ? {...a, store: st.url} : null)
		const installed = state.apps.find((x) => x.id === id)
		if (installed?.store) {
			const st = stores.find((x) => x.url.toLowerCase() === installed.store.toLowerCase())
			return withStore(st?.apps.find((x) => x.id === id), st ?? {}) ?? null
		}
		if (installed) {
			for (const st of stores) {
				const a = st.apps.find((x) => x.id === id && !x.web)
				if (a) return withStore(a, st)
			}
		}
		for (const st of stores) {
			const a = st.apps.find((x) => x.id === id)
			if (a) return withStore(a, st)
		}
		return null
	}

	const entropyKey = () => createHmac('sha256', secret).update('omarchy-server app entropy v1').digest('hex')
	const deriveEntropy = (identifier) => createHmac('sha256', entropyKey()).update(identifier).digest('hex')
	const appPassword = (id) => deriveEntropy(`app-${id}-seed-APP_PASSWORD`)
	function composeEnv(app, {isolate = false} = {}) {
		const dir = appDir(app.id)
		const host = os.hostname().split('.')[0]
		const needed = new Set(Array.isArray(app.needs) ? app.needs : [])
		const others = isolate ? {} : Object.assign({}, ...state.apps.filter((a) => a.id !== app.id && (needed.has(a.id) || (a.implements ?? []).some((id) => needed.has(id)))).map((a) => a.exports ?? {}))
		return {
			...engineEnv,
			...others,
			...(app.exports ?? {}),
			NETWORK_IP: SHARED_SUBNET.split('/')[0],
			TOR_PROXY_IP,
			TOR_PROXY_PORT,
			TOR_PASSWORD,
			TOR_DATA_DIR: join(base, 'shared-root', 'tor', 'data'),
			HOME: home,
			APP_DATA_DIR: dir,
			APP_DATA_ROOT: dir,
			APP_ID: app.id,
			APP_DOMAIN: `${host}.local`,
			APP_VERSION: String(app.version ?? ''),
			APP_PROXY_PORT: String(app.port ?? ''),
			APP_HIDDEN_SERVICE: 'not-enabled.onion',
			TZ: process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
			GATEWAY_IP: '127.0.0.1',
			DEVICE_HOSTNAME: host,
			DEVICE_DOMAIN_NAME: `${host}.local`,
			APP_PASSWORD: appPassword(app.id),
			APP_SEED: deriveEntropy(`app-${app.id}-seed`),
			APP_SEED_32: deriveEntropy(`app-${app.id}-seed`).slice(0, 32),
			UMBREL_ROOT: join(base, 'shared-root'),
			...resolveLibraryEnv(home, dir, app.libraries),
			SERVER_IP: serverIp(),
			DOCKER_SOCKET: engineEnv.DOCKER_HOST.replace(/^unix:\/\//, ''),
			PUID: String(APP_UID),
			PGID: String(APP_UID),
			APP_GATEWAY_KEY: deriveEntropy(`app-${app.id}-gateway`),
			...Object.fromEntries((app.folderIds ?? []).map((id) => [folderVar(id), app.folders?.[id] ?? join(dir, 'folders', id)])),
			...(oidcRuntimeVars.get(app.id) ?? {}),
		}
	}
	async function sharedRoot() {
		const storage = join(base, 'shared-root', 'data', 'storage')
		await mkdir(storage, {recursive: true})
		const link = join(storage, 'downloads')
		if (!(await exists(link))) {
			await mkdir(join(home, 'Downloads'), {recursive: true})
			await symlink(join(home, 'Downloads'), link).catch(() => {})
		}
	}
	const usbFile = (id) => join(appDir(id), 'compose.usb.yml')
	const oidcFile = (id) => join(appDir(id), 'compose.oidc.yml')
	const isLoopbackHost = (h) => {
		const clean = String(h ?? '').toLowerCase().replace(/^\[|\]$/g, '')
		return clean === 'localhost' || clean === '::1' || clean.startsWith('127.')
	}
	function lanIpv4s() {
		const out = []
		for (const [name, list] of Object.entries(os.networkInterfaces())) {
			if (virtualInterface.test(name) || /^tailscale/i.test(name)) continue
			for (const i of list ?? []) if (!i.internal && i.family === 'IPv4' && !out.includes(i.address)) out.push(i.address)
		}
		return out
	}
	function usableIssuerHint(raw) {
		const v = String(raw ?? '').trim()
		if (!v) return ''
		try {
			const u = new URL(v)
			if ((u.protocol !== 'https:' && u.protocol !== 'http:') || !u.hostname || u.username || u.password) return ''
			if (isLoopbackHost(u.hostname)) return ''
			return u.origin
		} catch {
			return ''
		}
	}
	async function effectiveIssuerForApp(issuerHint = '') {
		const st = await oidc?.procedures['oidc.status'].run().catch(() => null)
		if (st?.issuerUrl) return st.issuerUrl
		const hasCa = await exists(join(tlsDir, 'ca.crt'))
		const ip = serverIp()
		if (ip && !isLoopbackHost(ip)) return `${hasCa ? 'https' : 'http'}://${ip}:${webPort}`
		const hint = usableIssuerHint(issuerHint)
		if (hint) return hint
		return `${hasCa ? 'https' : 'http'}://${os.hostname()}.local:${webPort}`
	}
	async function resolveSpecForApp(app, src = null) {
		if (!app || app.system) return null
		const manifest = src ? (src.manifestOidc ?? null) : (app.manifestOidc ?? (await findInRegistry(app.id).catch(() => null))?.manifestOidc ?? null)
		return resolveAppOidcSpec(app.id, manifest)
	}
	async function readSecretFromOverlay(appId) {
		const raw = await readFile(oidcFile(appId), 'utf8').catch(() => '')
		const m = /omarchy_oidc_[A-Za-z0-9_-]{16,}/.exec(raw)
		return m ? m[0] : ''
	}
	async function writeOidcOverlay(app, spec, {issuerHint = '', forceEnabled = false} = {}) {
		const path = oidcFile(app.id)
		const enabled = forceEnabled || Boolean(app.oidc?.enabled)
		if (!oidc || !enabled || !spec || app.system) {
			oidcRuntimeVars.delete(app.id)
			await rm(path, {force: true}).catch(() => {})
			return null
		}
		const ts = await getTailscaleStatus?.().catch(() => null)
		const issuerUrl = await effectiveIssuerForApp(issuerHint)
		const redirectUris = buildAppRedirectUris({
			port: app.port,
			redirectPaths: spec.redirectPaths,
			issuerUrl,
			hostname: os.hostname(),
			ips: lanIpv4s(),
			tailscaleDns: ts?.available ? ts.self?.dnsName : '',
			tailscaleIps: ts?.available ? ts.self?.ips : [],
		})
		const existingSecret = await readSecretFromOverlay(app.id)
		const ensured = await oidc.ensureAppClient({
			appId: app.id,
			name: app.name,
			redirectUris,
			requirePkce: spec.requirePkce,
			existingSecret,
		})
		const vars = oidcVarsFor(issuerUrl, ensured.client.id, ensured.clientSecret, app.port)
		oidcRuntimeVars.set(app.id, vars)
		const composeText = await readFile(join(appDir(app.id), 'compose.omarchy.yml'), 'utf8').catch(() => '')
		const {caPath, bundlePath} = issuerUrl.startsWith('https://')
			? await buildOidcCaBundle({caCertPath: join(tlsDir, 'ca.crt'), outDir: appDir(app.id)})
			: {caPath: null, bundlePath: null}
		const overlay = oidcComposeOverlay({composeText, app, spec, oidcVars: vars, caPath, bundlePath, issuerUrl})
		if (!overlay) await rm(path, {force: true}).catch(() => {})
		else await writeAtomic(path, overlay, {mode: 0o600})
		return {client: ensured.client, clientSecret: ensured.clientSecret, issuerUrl, created: ensured.created}
	}
	async function writeUsbOverlay(app) {
		const path = usbFile(app.id)
		const text = await readFile(join(appDir(app.id), 'compose.omarchy.yml'), 'utf8').catch(() => '')
		const names = Object.keys((YAML.parse(text) ?? {}).services ?? {})
		const plugged = []
		for (const d of app.usbDevices ?? []) if (d?.path && (await deviceExists(d.path))) plugged.push(d)
		const overlay = usbComposeOverlay(names, plugged)
		if (!overlay) await rm(path, {force: true})
		else await writeFile(path, overlay, {mode: 0o600})
		return plugged.map((d) => d.id)
	}
	async function compose(app, ...args) {
		const files = ['-f', join(appDir(app.id), 'compose.omarchy.yml')]
		const extra = usbFile(app.id)
		if (await exists(extra)) files.push('-f', extra)
		const oidcExtra = oidcFile(app.id)
		if (await exists(oidcExtra)) files.push('-f', oidcExtra)
		try {
			return await run('docker-compose', ['-p', project(app.id), ...files, ...args], {env: composeEnv(app), cwd: appDir(app.id)})
		} catch (e) {
			if (/Cannot connect to the Docker daemon|podman\.sock.*(refused|no such file)/i.test(String(e.message))) {
				const h = await engineHealth({fresh: true})
				if (!h.ok) throw new RpcError('PRECONDITION_FAILED', h.message)
			}
			throw e
		}
	}
	async function pullApp(app) {
		const text = await readFile(join(appDir(app.id), 'compose.omarchy.yml'), 'utf8').catch(() => '')
		let local = false
		try {
			const doc = YAML.parse(text) ?? {}
			const images = Object.values(doc.services ?? {}).map((s) => s?.image).filter(Boolean)
			local = images.length > 0 && images.every((img) => String(img).startsWith('localhost/'))
		} catch {}
		if (!local) await compose(app, 'pull')
	}

	async function createBindSources(app, text) {
		const overlay = {...process.env, ...composeEnv(app)}
		const dotenv = expandDotEnv(parseDotEnv(await readFile(join(appDir(app.id), '.env'), 'utf8').catch(() => '')), overlay)
		const env = {...dotenv, ...overlay}
		const shared = join(base, 'shared-root')
		const doc = YAML.parse(text) ?? {}
		app.dataDirs = []
		app.userDirs = []
		const dir = appDir(app.id)
		const allowed = [dir, shared, ...Object.values(USER_DIRS).map((d) => join(home, d)), ...Object.values(app.folders ?? {}).filter((p) => typeof p === 'string')]
		for (const s of Object.values(doc.services ?? {})) {
			for (const v of s?.volumes ?? []) {
				if (v && typeof v === 'object' && (v.type === 'volume' || v.type === 'tmpfs')) continue
				const src = typeof v === 'string' ? expandVars(v, env).split(':')[0] : v?.source && expandVars(v.source, env)
				if (!src || typeof src !== 'string') continue
				if (typeof v === 'string' && !src.startsWith('/') && !src.startsWith('.') && !src.startsWith('~')) continue
				const path = bindHostPath(src, {home, cwd: dir})
				if (!path.startsWith('/') || path.includes('\0') || CLOCK_FILES.includes(path)) continue
				const real = realpathExisting(path)
				if (under(path, dir) && (await lstat(path).then((st) => st.isSymbolicLink(), () => false))) {
					const target = await realpath(path).catch(() => '')
					const ownTarget = target && (under(target, dir) || under(target, shared))
					const ok = ownTarget || (target && allowed.some((d) => under(target, d)) && !refusedMount(target, home))
					if (!ok) await rm(path, {force: true})
				}
				const own = under(real, dir) || under(real, shared)
				if (!own && (refusedMount(real, home) || refusedMount(path, home))) continue
				const mine = Object.values(USER_DIRS).map((d) => join(home, d)).find((d) => under(path, d) || under(real, d))
				if (mine) {
					if (!(await exists(path))) await mkdir(path, {recursive: true})
					app.userDirs = [...new Set([...(app.userDirs ?? []), mine])]
					continue
				}
				if (!under(path, dir) && !under(path, shared) && !under(real, dir) && !under(real, shared)) continue
				if (!(await exists(path))) await mkdir(path, {recursive: true})
				if (under(path, dir) && under(realpathExisting(path), dir) && path !== dir && (await lstat(path).then((st) => st.isDirectory(), () => false))) app.dataDirs.push(path)
			}
		}
	}
	async function prepareOwnership(app) {
		const dirs = [...new Set(app.dataDirs ?? [])]
		if (dirs.length) await run('podman', ['unshare', 'chown', '-R', `${APP_UID}:${APP_UID}`, ...dirs], {env: engineEnv})
		const sub = await subordinateId()
		if (sub !== null) {
			for (const dir of new Set([join(home, 'Downloads'), ...(app.userDirs ?? [])]))
				for (const flags of [['-R', '-m'], ['-R', '-d', '-m']]) await run('setfacl', [...flags, `u:${sub + APP_UID - 1}:rwX`, dir]).catch(() => {})
		}
	}
	async function subordinateId() {
		const user = os.userInfo().username
		const line = (await readFile('/etc/subuid', 'utf8').catch(() => '')).split('\n').find((l) => l.startsWith(`${user}:`))
		const start = Number(line?.split(':')[1])
		return Number.isInteger(start) ? start : null
	}
	const removeAppDir = async (id) => {
		if (!(await exists(appDir(id)))) return
		await run('podman', ['unshare', 'rm', '-rf', appDir(id)], {env: engineEnv}).catch(() => rm(appDir(id), {recursive: true, force: true}))
	}

	async function runExports(app, dir = appDir(app.id), {isolate = false} = {}) {
		if (!(await exists(join(dir, 'exports.sh')))) return {}
		const base = composeEnv({...app, exports: {}}, {isolate})
		base.APP_DATA_DIR = dir
		base.APP_DATA_ROOT = dir
		const ips = Object.values(os.networkInterfaces()).flat().filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => i.address).join(' ')
		const own = `app-${app.id}-`
		const allowed = (id) => !app.ownSecretsOnly || id.startsWith(own)
		const MARK = '__OMARCHY_WANTED__'
		const script = [
			'derive_entropy() { local v; v=$(printf "%s\\n" "$OMARCHY_DERIVED" | awk -F "\\t" -v id="$1" \'$1 == id { print $2; exit }\'); if [ -z "$v" ]; then printf "%s\\n" "$1" >> /tmp/.wanted; v=0000000000000000000000000000000000000000000000000000000000000000; fi; printf "%s" "$v"; }',
			'hostname() { case "$1" in -I|--all-ip-addresses) echo "$OMARCHY_HOST_IPS" ;; *) echo "$DEVICE_HOSTNAME" ;; esac; }',
			'app_entropy_identifier="app-${APP_ID}-seed"',
			'EXPORTS_APP_ID="$APP_ID" EXPORTS_APP_DIR="$APP_DATA_DIR" EXPORTS_TOR_DATA_DIR="$TOR_DATA_DIR"',
			'cd "$APP_DATA_DIR" && . ./exports.sh >/dev/null 2>&1',
			'unset OMARCHY_DERIVED',
			'env -0',
			`if [ -f /tmp/.wanted ]; then printf '${MARK}\\0'; tr '\\n' '\\0' < /tmp/.wanted; fi`,
		].join('\n')
		const table = new Map()
		const refused = new Set()
		let result = {}
		for (let pass = 0; pass < 4; pass++) {
			const env = {...base, OMARCHY_DERIVED: [...table].map(([k, v]) => `${k}\t${v}`).join('\n'), OMARCHY_HOST_IPS: ips, PATH: '/usr/bin'}
			delete env.DOCKER_HOST
			const setenv = Object.entries(env).flatMap(([k, v]) => ['--setenv', k, String(v)])
			const out = await run(
				'bwrap',
				['--ro-bind', '/usr', '/usr', '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib', '/lib64', '--ro-bind', '/etc/ssl', '/etc/ssl', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--bind', dir, dir, '--unshare-all', '--die-with-parent', '--clearenv', ...setenv, '/usr/bin/bash', '-c', script],
				{timeout: 15_000},
			).catch(() => '')
			const parts = out.split('\0')
			const at = parts.indexOf(MARK)
			const wanted = at < 0 ? [] : parts.slice(at + 1).filter((id) => id && !table.has(id) && !refused.has(id))
			result = {}
			for (const pair of at < 0 ? parts : parts.slice(0, at)) {
				const i = pair.indexOf('=')
				const k = pair.slice(0, i)
				if (i > 0 && /^[A-Z][A-Z0-9_]*$/.test(k) && !(k in env) && k !== 'PWD' && k !== 'SHLVL' && k !== 'OLDPWD' && k !== '_') result[k] = pair.slice(i + 1)
			}
			if (!wanted.length) break
			for (const id of wanted.slice(0, 64)) {
				if (id.length > 512 || /[\t\n]/.test(id) || !allowed(id)) {
					refused.add(id)
					console.error(`[omarchyd] ${app.id}: exports.sh asked for another app’s secret (${id.slice(0, 80)}); refused`)
				} else table.set(id, deriveEntropy(id))
			}
		}
		return result
	}

	async function engineAvailable() {
		const ok = await run('docker-compose', ['version'], {env: engineEnv}).then(() => true, () => false)
		const sock = engineEnv.DOCKER_HOST.replace(/^unix:\/\//, '')
		return ok && (await exists(sock))
	}

	let health = null
	async function engineHealth({fresh = false} = {}) {
		if (!fresh && health && Date.now() - health.at < 30_000) return health
		health = {...(await podmanHealth(run, engineEnv, home)), at: Date.now()}
		return health
	}

	async function liveState(a) {
		if (a.system) return systemApps ? systemApps.liveState(a) : 'unknown'
		try {
			const text = (await compose(a, 'ps', '-a', '--format', 'json')).trim()
			const rows = text.startsWith('[') ? JSON.parse(text) : text.split('\n').filter(Boolean).map((l) => JSON.parse(l))
			const states = rows.map((r) => String(r.State ?? r.state ?? '').toLowerCase())
			return states.length && states.some((s) => s === 'running') ? 'running' : 'stopped'
		} catch {
			return 'unknown'
		}
	}
	async function readStates() {
		const apps = state.apps.filter((a) => !busy.has(a.id) && a.state !== 'error')
		const out = new Map()
		let rows = null
		if (!apps.some((a) => !a.system)) rows = []
		else try {
			const text = await run('podman', ['ps', '-a', '--format', 'json'], {env: engineEnv, timeout: 15_000})
			const parsed = JSON.parse(text || 'null')
			if (Array.isArray(parsed)) rows = parsed
		} catch {}
		if (rows) {
			const byProject = new Map()
			for (const r of rows) {
				const p = r.Labels?.['com.docker.compose.project']
				if (p) byProject.set(p, [...(byProject.get(p) ?? []), String(r.State ?? '').toLowerCase()])
			}
			await Promise.all(
				apps.map(async (a) => {
					if (a.system) return out.set(a.id, await liveState(a))
					const states = byProject.get(project(a.id)) ?? []
					const st = states.some((x) => x === 'running') ? 'running' : 'stopped'
					out.set(a.id, await shownLive(a, st))
				}),
			)
		} else await Promise.all(apps.map(async (a) => out.set(a.id, await shownLive(a, await liveState(a)))))
		return out
	}
	async function liveStates() {
		if (Date.now() - statesAt < 1500) return statesCache
		statesInFlight ??= readStates()
			.then((m) => ((statesCache = m), (statesAt = Date.now()), m))
			.finally(() => (statesInFlight = null))
		return Promise.race([statesInFlight, new Promise((r) => setTimeout(() => r(statesCache), 3000).unref?.())])
	}

	const KEEP_RUNNING = /^(always|unless-stopped|on-failure(:\d+)?)$/
	const HEAL_AGAIN_MS = 5 * 60_000
	const healedAt = new Map()
	async function healPartial() {
		const apps = state.apps.filter((a) => !a.system && !busy.has(a.id) && a.state !== 'error')
		if (!apps.length) return []
		let rows
		try {
			rows = JSON.parse((await run('podman', ['ps', '-a', '--format', 'json'], {env: engineEnv, timeout: 15_000})) || 'null')
		} catch {
			return []
		}
		if (!Array.isArray(rows)) return []
		const healed = []
		for (const a of apps) {
			if (busy.has(a.id) || Date.now() - (healedAt.get(a.id) ?? 0) < HEAL_AGAIN_MS) continue
			const mine = rows.filter((r) => r.Labels?.['com.docker.compose.project'] === project(a.id))
			const stateOf = (r) => String(r.State ?? '').toLowerCase()
			if (!mine.some((r) => stateOf(r) === 'running')) continue
			let services
			try {
				services = YAML.parse(await readFile(join(appDir(a.id), 'compose.omarchy.yml'), 'utf8'))?.services ?? {}
			} catch {
				continue
			}
			const names = [
				...new Set(
					mine
						.filter((r) => ['exited', 'stopped', 'created'].includes(stateOf(r)))
						.map((r) => r.Labels?.['com.docker.compose.service'])
						.filter((svc) => svc && KEEP_RUNNING.test(String(services[svc]?.restart ?? ''))),
				),
			]
			if (!names.length) {
				if (lanIdentityWanted(a.lanIdentity) && !(await appLanIpv4(a))) {
					try {
						await ensureAppMacvlan(a)
						await attachAppMacvlan(a)
						healed.push({appId: a.id, services: []})
					} catch (error) {
						console.error(`[omarchyd] ${a.id}: couldn’t attach the LAN address again:`, String(error?.message ?? error).slice(-300))
					}
				}
				continue
			}
			healedAt.set(a.id, Date.now())
			busy.set(a.id, {state: 'starting'})
			try {
				await compose(a, 'up', '-d', '--no-recreate', ...names)
				if (lanIdentityWanted(a.lanIdentity)) {
					await ensureAppMacvlan(a)
					await attachAppMacvlan(a)
				}
				console.error(`[omarchyd] ${a.id}: ${names.join(', ')} had stopped while the rest of the app ran; started again`)
				healed.push({appId: a.id, services: names})
			} catch (error) {
				console.error(`[omarchyd] ${a.id}: couldn’t start ${names.join(', ')} again:`, String(error?.message ?? error).slice(-300))
			} finally {
				busy.delete(a.id)
			}
		}
		return healed
	}
	let healTimer = null
	if (healEveryMs > 0) {
		ready.then(() => {
			if (closed) return
			healTimer = setInterval(() => healPartial().catch(() => {}), healEveryMs)
			healTimer.unref?.()
		}, () => {})
	}

	const bootedAt = Date.now()
	const startedAt = new Map()
	const markStarted = (id) => startedAt.set(id, Date.now())

	function askWeb(app, {timeout = 6000} = {}) {
		const target = app.internalPort ?? app.port
		if (!target) return Promise.resolve({result: 'no-web'})
		const secureUpstream = !!app.internalPort && !!app.internalHttps
		return new Promise((resolve) => {
			const opts = {host: '127.0.0.1', port: target, path: app.path || '/', method: 'GET', timeout, headers: {accept: 'text/html'}, ...(secureUpstream ? {rejectUnauthorized: false} : {})}
			const req = (secureUpstream ? https : http).request(opts, (r) => {
				r.resume()
				resolve({result: 'answered', status: r.statusCode, location: r.headers.location ?? null})
			})
			req.on('timeout', () => (req.destroy(), resolve({result: 'timeout'})))
			req.on('error', (e) => resolve({result: e.code === 'ECONNREFUSED' ? 'refused' : 'error', error: e.code ?? e.message}))
			req.end()
		})
	}
	const LIST_WEB_MS = 800
	async function shownLive(app, container) {
		if (container !== 'running' || app.system) return container
		if (!(app.internalPort || app.port)) return container
		const asked = await askWeb(app, {timeout: LIST_WEB_MS})
		if (asked.result === 'answered' && (asked.status ?? 500) < 500) return 'running'
		if (asked.result !== 'refused' && asked.result !== 'timeout') return container
		const runningForMs = Date.now() - (startedAt.get(app.id) ?? bootedAt)
		return runningForMs > startGraceMs ? 'stopped' : 'running'
	}
	async function probe(app) {
		const asked = await askWeb(app)
		if (asked.result === 'no-web') return {...asked, readiness: 'no-web'}
		const gatewayUp = () => gateways.has(app.id) || gateways.has(gatewayKey(app.id, true))
		if (!gatewayUp() && app.port && !busy.has(app.id)) await openGateways(app).catch(() => {})
		const answeredOk = asked.result === 'answered' && asked.status < 500
		const container = answeredOk ? 'running' : busy.has(app.id) ? 'running' : await liveState(app)
		const runningForMs = busy.has(app.id) ? 0 : Date.now() - (startedAt.get(app.id) ?? bootedAt)
		const readiness = readinessOf({probe: asked, container, runningForMs, graceMs: startGraceMs, gatewayOpen: gatewayUp()})
		return {...asked, gateway: gatewayUp(), container, runningFor: Math.round(runningForMs / 1000), readiness}
	}
	async function pageTarget(appId) {
		await ready
		const local = state.apps.find((app) => app.id === appId)
		if (local) return {app: local, remote: false}
		const remote = (await remoteApps().catch(() => [])).find((app) => app && app.id === appId)
		if (!remote) throw new RpcError('NOT_FOUND', 'That app isn’t installed')
		await queueRemoteViews([remote])
		const view = remoteViews.get(appId)
		if (!view?.relay?.port) throw new RpcError('PRECONDITION_FAILED', 'That page isn’t open yet')
		return {app: {...remote, viewPort: view.viewPort}, remote: true, relayPort: view.relay.port, openedAt: view.openedAt}
	}
	async function probeApp(appId) {
		const local = state.apps.find((app) => app.id === appId)
		if (local) return probe(local)
		const found = await pageTarget(appId)
		const asked = await askWeb({port: found.relayPort, path: found.app.path || '/'})
		const gatewayOpen = gateways.has(`remote:${appId}`)
		const runningForMs = Date.now() - (found.openedAt ?? Date.now())
		const readiness = readinessOf({probe: asked, container: 'running', runningForMs, graceMs: startGraceMs, gatewayOpen})
		return {...asked, gateway: gatewayOpen, container: 'running', runningFor: Math.round(runningForMs / 1000), readiness}
	}

	async function list() {
		await ready
		if (!registryCache && !registryWarm) registryWarm = registry().catch(() => {}).finally(() => (registryWarm = null))
		const live = await liveStates()
		const local = await Promise.all(state.apps.map(async (a) => {
			const b = busy.get(a.id)
			const lanOn = lanIdentityWanted(a.lanIdentity)
			const lanAddress = lanOn && (b?.state ?? live.get(a.id)) === 'running' ? await appLanIpv4(a) : ''
			return {
				id: a.id,
				name: a.name,
				version: a.version,
				icon: a.icon,
				port: a.port,
				internalPort: a.internalPort,
				...(a.viewPort ? {viewPort: a.viewPort} : {}),
				path: appPath(a.path),
				...(a.requiresHttps ? {requiresHttps: true} : {}),
				...(a.system ? {system: true} : {}),
				state: b?.state ?? (a.state === 'error' ? 'unknown' : (live.get(a.id) ?? 'unknown')),
				...(b?.progress !== undefined ? {progress: b.progress} : {}),
				...(a.state === 'error' ? {error: a.error} : {}),
				credentials: (() => {
					const password = a.deterministicPassword ? appPassword(a.id) : a.defaultPassword
					const apiToken = a.store === PUBLISHED_STORE && !!password && (a.openPorts?.length ?? 0) > 0
					return {defaultUsername: a.defaultUsername, defaultPassword: password, showBeforeOpen: !!password, ...(apiToken ? {label: 'API token'} : {})}
				})(),
				...(a.store === PUBLISHED_STORE && a.openPorts?.[0] ? {apiPort: a.openPorts[0]} : {}),
				...(a.portMoves && Object.keys(a.portMoves).length ? {movedPorts: Object.entries(a.portMoves).map(([from, to]) => ({from: Number(from), to}))} : {}),
				computerId: 'server',
				computerKind: 'server',
				...(a.port || a.viewPort || a.openPorts?.length ? {expose: exposeOf(a)} : {}),
				...(a.oidc?.enabled ? {oidc: {enabled: true, mode: a.oidc.mode}} : {}),
				...(a.libraries && Object.keys(a.libraries).length ? {libraries: resolvedLibraries(home, appDir(a.id), a.libraries)} : {}),
				...(lanOn ? {lanIdentity: true, lanName: listedLanName(a), ...(lanAddress ? {lanAddress} : {})} : {}),
			}
		}))
		const remote = await remoteApps().catch(() => [])
		const elsewhere = (Array.isArray(remote) ? remote : []).filter((a) => a && a.id && a.computerId && a.computerId !== 'server')
		await queueRemoteViews(elsewhere)
		const liveRemote = new Map()
		const lanRemote = new Map()
		const kindOf = new Map()
		await Promise.all(elsewhere.map(async (app) => {
			const host = await appHost(app.computerId).catch(() => null)
			kindOf.set(app.id, host?.container ? 'container' : host?.guestOf ? 'virtual' : 'physical')
			if (busy.has(app.id)) return
			try {
				const data = await controlRemote(app, 'state')
				if (data?.state === 'running' || data?.state === 'stopped') liveRemote.set(app.id, data.state)
				if (typeof data?.lanAddress === 'string' && /^\d{1,3}(?:\.\d{1,3}){3}$/.test(data.lanAddress)) lanRemote.set(app.id, data.lanAddress)
			} catch {}
		}))
		return [...local, ...elsewhere.map((app) => {
			const pending = busy.get(app.id)
			const {usbDevices: _usbDevices, usbApplied: _usbApplied, ...shown} = app
			const lanAddress = lanRemote.get(app.id) || app.lanAddress
			return {...shown, computerKind: kindOf.get(app.id) || 'physical', state: pending?.state ?? liveRemote.get(app.id) ?? app.state, ...(pending?.progress !== undefined ? {progress: pending.progress} : {}), ...(app.lanIdentity === true ? {lanIdentity: true, lanName: listedLanName(app), ...(lanAddress ? {lanAddress} : {})} : {})}
		})]
	}
	const findInstalled = (id) => {
		const a = state.apps.find((x) => x.id === id)
		if (!a) throw new RpcError('NOT_FOUND', 'That app isn’t installed')
		return a
	}

	async function ensureSharedNetwork() {
		if (await run('podman', ['network', 'exists', SHARED_NETWORK], {env: engineEnv}).then(() => true, () => false)) return
		await run('podman', ['network', 'create', '--subnet', SHARED_SUBNET, '--gateway', SHARED_GATEWAY, SHARED_NETWORK], {env: engineEnv}).catch(async (e) => {
			if (!(await run('podman', ['network', 'exists', SHARED_NETWORK], {env: engineEnv}).then(() => true, () => false))) throw e
		})
	}

	async function ensureTor() {
		await ensureSharedNetwork()
		const dir = join(base, 'system', 'tor')
		await mkdir(join(base, 'shared-root', 'tor', 'data'), {recursive: true})
		await mkdir(dir, {recursive: true})
		const file = join(dir, 'compose.yml')
		const doc = {
			services: {
				tor: {
					image: 'docker.io/library/alpine:3.20',
					container_name: 'omarchy_tor_1',
					restart: 'unless-stopped',
					command: ['sh', '-c', `apk add --no-cache tor >/dev/null && exec tor --SocksPort 0.0.0.0:${TOR_PROXY_PORT} --ControlPort 0.0.0.0:9051 --HashedControlPassword "$$(tor --quiet --hash-password ${TOR_PASSWORD} | tail -n1)" --DataDirectory /var/lib/tor`],
					networks: {default: {ipv4_address: TOR_PROXY_IP}},
				},
			},
			networks: {default: {name: SHARED_NETWORK, external: true}},
		}
		await writeFile(file, YAML.stringify(doc), {mode: 0o600})
		await run('docker-compose', ['-p', 'omarchy-tor', '-f', file, 'up', '-d'], {env: engineEnv, cwd: dir})
	}
	async function composeMentionsTor(dir) {
		for (const name of ['compose.omarchy.yml', ...COMPOSE_FILES]) {
			const text = await readFile(join(dir, name), 'utf8').catch(() => '')
			if (/\$\{?TOR_PROXY_IP\b/.test(text) || text.includes(TOR_PROXY_IP)) return true
		}
		return false
	}
	async function stopTorIfIdle(exceptId) {
		const dir = join(base, 'system', 'tor')
		const file = join(dir, 'compose.yml')
		if (!(await exists(file))) return
		for (const other of state.apps) {
			if (other.id === exceptId) continue
			if (await composeMentionsTor(appDir(other.id))) return
		}
		if (!(await exists(file))) return
		await run('docker-compose', ['-p', 'omarchy-tor', '-f', file, 'down'], {env: engineEnv, cwd: dir}).catch(async (error) => {
			if (await exists(file)) throw error
		})
		await rm(dir, {recursive: true, force: true})
	}

	async function copyListing(src, app) {
		const dir = appDir(app.id)
		const fresh = !(await exists(dir))
		const filter = async (p) => {
			if (p.split('/').includes('.git')) return false
			const st = await lstat(p).catch(() => null)
			if (!st?.isSymbolicLink()) return true
			const target = await realpath(p).catch(() => null)
			const root = await realpath(src.folder).catch(() => src.folder)
			return !!(target && under(target, root))
		}
		if (fresh) return cp(src.folder, dir, {recursive: true, filter})
		const stage = await mkdtemp(join(base, `.update-${app.id}-`))
		try {
			await cp(src.folder, stage, {recursive: true, filter})
			const data = (app.dataDirs ?? []).filter((d) => d.startsWith(`${dir}/`))
			for (const rel of await readdir(stage, {recursive: true})) {
				const target = join(dir, rel)
				const inData = data.some((d) => target === d || target.startsWith(`${d}/`))
				if (!inData) continue
				const isFile = await stat(join(stage, rel)).then((st) => !st.isDirectory(), () => false)
				if (isFile && (await lstat(target).then(() => true, () => false))) await rm(join(stage, rel), {force: true})
			}
			try {
				await cp(stage, dir, {recursive: true, force: true})
			} catch (error) {
				if (!['EACCES', 'EPERM'].includes(error.code)) throw error
				await run('podman', ['unshare', 'cp', '-rT', '--no-preserve=ownership', stage, dir], {env: engineEnv})
			}
			for (const name of ['omarchy-compose.yml', 'docker-compose.yml', 'exports.sh']) {
				if (await exists(join(stage, name))) continue
				const target = join(dir, name)
				if (data.some((d) => target === d || target.startsWith(`${d}/`))) continue
				await rm(target, {force: true})
			}
		} finally {
			await rm(stage, {recursive: true, force: true}).catch(() => {})
		}
	}

	function takenLoopbacks(exceptId) {
		const used = new Set()
		for (const other of state.apps) {
			if (other.port) used.add(other.port)
			if (other.viewPort) used.add(other.viewPort)
			if (other.id === exceptId) continue
			if (other.internalPort) used.add(other.internalPort)
			if (other.mcpInternalPort) used.add(other.mcpInternalPort)
		}
		return used
	}

	async function allocateLoopback(appId, used, keep = new Set()) {
		const span = 9000
		const base = 20_000
		let p = base + (parseInt(createHash('sha256').update(String(appId)).digest('hex').slice(0, 4), 16) % span)
		for (let n = 0; n < span; n++) {
			if (!used.has(p) && (keep.has(p) || (await portFree(p)))) {
				used.add(p)
				return p
			}
			p = base + ((p - base + 1) % span)
		}
		throw new Error(`No free private port for ${appId}`)
	}

	async function systemPortFor(app) {
		const keep = new Set([app.internalPort, app.mcpInternalPort].filter((p) => Number.isInteger(p)))
		return allocateLoopback(app.id, takenLoopbacks(app.id), keep)
	}

	function heldPorts(exceptId) {
		const held = new Map()
		for (const other of state.apps) {
			if (other.id === exceptId || other.state === 'error') continue
			for (const p of [other.port, other.viewPort, ...(other.openPorts ?? []), ...(other.hostPorts ?? [])]) if (Number.isInteger(p)) held.set(p, other.name ?? other.id)
		}
		return held
	}
	async function placeHostPorts(app, text, expand) {
		const held = heldPorts(app.id)
		const own = new Set(app.hostPorts ?? [])
		const fresh = app.state === 'installing'
		const moves = {...(app.portMoves ?? {})}
		const final = []
		const taken = new Set(held.keys())
		for (const p of publishedHostPorts(text, expand)) {
			if (p.host < 1024) {
				final.push(p.host)
				continue
			}
			if (moves[p.host]) {
				final.push(moves[p.host])
				continue
			}
			const busy = held.has(p.host) || taken.has(p.host) || (fresh && !own.has(p.host) && !(await portFree(p.host)))
			if (!busy) {
				taken.add(p.host)
				final.push(p.host)
				continue
			}
			if (portIsFixed(p.host, p.proto)) {
				const who = held.get(p.host)
				throw new RpcError('CONFLICT', `${app.name ?? app.id} needs port ${p.host}${p.proto === 'udp' ? ' (UDP)' : ''}, and ${who ? `${who} already uses it` : 'another program on this server already uses it'}. Other devices look for it on that number, so it can’t move.`)
			}
			let to = null
			for (let start = Math.max(p.host, 10_000); !to; ) {
				const next = nextHostPort(start, taken)
				if (!next) break
				if (await portFree(next)) to = next
				else (taken.add(next), (start = next))
			}
			if (!to) throw new RpcError('CONFLICT', `No free port to move ${app.name ?? app.id}’s port ${p.host} to`)
			taken.add(to)
			moves[p.host] = to
			final.push(to)
		}
		if (Object.keys(moves).length) app.portMoves = moves
		else delete app.portMoves
		if (final.length) app.hostPorts = [...new Set(final)]
		else delete app.hostPorts
		return movePorts(text, moves, expand)
	}
	async function portsOf(app) {
		const text = await readFile(join(appDir(app.id), 'compose.omarchy.yml'), 'utf8').catch(() => '')
		const back = Object.fromEntries(Object.entries(app.portMoves ?? {}).map(([from, to]) => [to, Number(from)]))
		let extra = []
		try {
			extra = publishedHostPorts(text, whereFor(app).expand).map((p) => ({service: p.service, port: p.host, original: back[p.host] ?? p.host, proto: p.proto, fixed: portIsFixed(back[p.host] ?? p.host, p.proto)}))
		} catch {
		}
		const web = app.port ? {port: app.port, movable: !!app.internalPort} : null
		return {web, extra: extra.filter((p) => p.port !== app.port)}
	}
	async function setExpose(input) {
		await ready
		const app = findInstalled(String(input?.appId ?? ''))
		if (app.system) throw new RpcError('PRECONDITION_FAILED', `${app.name} doesn’t use this setting.`)
		const want = input?.expose === 'open' ? 'open' : 'local'
		if (exposeOf(app) === want) return {expose: want}
		if (want === 'open') app.expose = 'open'
		else delete app.expose
		await save()
		const ports = [...new Set([...(app.openPorts ?? []), app.port, app.viewPort].filter((p) => Number.isInteger(p)))]
		for (const p of ports) {
			await firewall?.close(p)
			await openFirewall(p, app)
		}
		return {expose: want}
	}
	async function setPorts(input) {
		await ready
		const app = findInstalled(String(input?.appId ?? ''))
		if (app.system) throw new RpcError('PRECONDITION_FAILED', `${app.name} doesn’t run in a container.`)
		if (busy.has(app.id)) throw new RpcError('CONFLICT', `${app.name} is busy`)
		const now = await portsOf(app)
		const wanted = []
		const check = async (to, label, mine) => {
			if (!Number.isInteger(to) || to < 1024 || to > 65535) throw new RpcError('BAD_REQUEST', `Use a port from 1024 to 65535 for ${label}`)
			if (RESERVED(to)) throw new RpcError('BAD_REQUEST', `Port ${to} is kept for My Own Data Center itself`)
			const who = heldPorts(app.id).get(to)
			if (who) throw new RpcError('CONFLICT', `${who} already uses port ${to}`)
			if (wanted.includes(to)) throw new RpcError('BAD_REQUEST', `Port ${to} is given twice`)
			if (!mine.includes(to) && !(await portFree(to))) throw new RpcError('CONFLICT', `Another program on this server already uses port ${to}`)
			wanted.push(to)
		}
		const mine = [app.port, app.viewPort, ...now.extra.map((p) => p.port)].filter(Number.isInteger)
		let webTo = null
		if (input?.port !== undefined && input.port !== null && Number(input.port) !== app.port) {
			if (!now.web) throw new RpcError('PRECONDITION_FAILED', `${app.name} has no web page`)
			if (!now.web.movable) throw new RpcError('PRECONDITION_FAILED', `${app.name} runs its page on port ${app.port} itself (it uses the server’s own network), so that port can’t move`)
			webTo = Number(input.port)
			await check(webTo, 'its web page', mine)
		}
		const rewrites = {}
		const moves = {...(app.portMoves ?? {})}
		for (const [from, toRaw] of Object.entries(input?.extra ?? {})) {
			const entry = now.extra.find((p) => p.original === Number(from) || p.port === Number(from))
			if (!entry) throw new RpcError('BAD_REQUEST', `${app.name} doesn’t publish port ${from}`)
			const to = Number(toRaw)
			if (to === entry.port) continue
			await check(to, `port ${entry.original}`, mine)
			rewrites[entry.port] = to
			if (to === entry.original) delete moves[entry.original]
			else moves[entry.original] = to
		}
		if (webTo === null && !Object.keys(rewrites).length) return {changed: false}
		busy.set(app.id, {state: 'restarting'})
		const composePath = join(appDir(app.id), 'compose.omarchy.yml')
		const before = {port: app.port, portMoves: app.portMoves, hostPorts: app.hostPorts, openPorts: app.openPorts, file: await readFile(composePath, 'utf8').catch(() => null)}
		try {
			const running = (await liveState(app)) === 'running'
			if (Object.keys(rewrites).length && before.file != null) {
				await writeFile(composePath, movePorts(before.file, rewrites, whereFor(app).expand), {mode: 0o600})
				if (Object.keys(moves).length) app.portMoves = moves
				else delete app.portMoves
				app.hostPorts = [...new Set([...(app.hostPorts ?? now.extra.map((p) => p.port)).map((p) => rewrites[p] ?? p)])]
				if (app.openPorts?.length) {
					for (const [old] of Object.entries(rewrites)) if (app.openPorts.includes(Number(old))) await firewall?.close(Number(old))
					app.openPorts = app.openPorts.map((p) => rewrites[p] ?? p)
				}
			}
			if (webTo !== null) {
				closeGateway(app.id)
				await firewall?.close(app.port)
				app.port = webTo
			}
			await save()
			if (running) {
				await compose(app, 'up', '-d', '--remove-orphans')
				if (app.lanIdentity) await attachAppMacvlan(app)
				markStarted(app.id)
			}
			await openGateways(app)
		} catch (error) {
			if (before.file != null) await writeFile(composePath, before.file, {mode: 0o600}).catch(() => {})
			closeGateway(app.id)
			for (const k of ['port', 'portMoves', 'hostPorts', 'openPorts']) {
				if (before[k] === undefined) delete app[k]
				else app[k] = before[k]
			}
			await save().catch(() => {})
			await openGateways(app).catch(() => {})
			throw new RpcError('INTERNAL', `${app.name}’s ports couldn’t change: ${error.message}`)
		} finally {
			busy.delete(app.id)
		}
		return {changed: true, ...(await portsOf(app))}
	}
	async function fixedPortConflict(src, planPorts) {
		const file = src.folder ? await readFirst(src.folder, COMPOSE_FILES).catch(() => null) : null
		if (!file?.text) return null
		let list
		try {
			list = publishedHostPorts(file.text)
		} catch {
			return null
		}
		const held = heldPorts(src.id)
		for (const p of list) {
			if (src.web && p.service === src.web.service && Number(String(typeof p.item === 'object' ? p.item.target : String(p.item).split('/')[0].split(':').pop())) === src.web.port) continue
			if (!portIsFixed(p.host, p.proto) || p.host < 1024) continue
			const who = held.get(p.host) ?? planPorts.get(p.host)
			if (who || !(await portFree(p.host))) return `${src.name} needs port ${p.host}${p.proto === 'udp' ? ' (UDP)' : ''}, and ${who ? `${who} already uses it` : 'another program on this server already uses it'}. Other devices look for it on that number, so it can’t move.`
			planPorts.set(p.host, src.name)
		}
		return null
	}

	async function placeApp(src, app) {
		const dir = appDir(app.id)
		await copyListing(src, app)
		for (const [variable, value] of Object.entries(app.libraries ?? {})) {
			if (value === 'inside') await mkdir(join(dir, 'library', variable.toLowerCase()), {recursive: true})
		}
		app.exports = await runExports(app)
		const c = await readYaml(dir, COMPOSE_FILES)
		const text = await readFile(join(dir, c.name), 'utf8')
		const used = takenLoopbacks(app.id)
		const keep = new Set([app.internalPort, app.mcpInternalPort].filter((p) => Number.isInteger(p)))
		const reserved = [await allocateLoopback(app.id, used, keep), await allocateLoopback(app.id, used, keep)]
		let cursor = 0
		const prepared = prepareCompose(app.id, text, () => {
			const p = reserved[cursor++]
			if (!Number.isInteger(p)) throw new Error(`No free private port for ${app.id}`)
			return p
		}, {shared: !!src.shared, vars: composeEnv(app), web: src.web ?? null, mcp: src.mcp ?? null})
		app.shared = !!src.shared
		if (app.shared) await ensureSharedNetwork()
		if (/\$\{?TOR_PROXY_IP\b/.test(text)) await ensureTor()
		let finalText = prepared.text
		if ((app.permissions ?? []).includes('containers')) {
			const sock = engineEnv.DOCKER_HOST.replace(/^unix:\/\//, '')
			const edited = YAML.parseDocument(finalText)
			if (edited.errors.length) throw edited.errors[0]
			const services = edited.get('services')
			if (YAML.isMap(services)) {
				for (const pair of services.items) {
					if (!YAML.isMap(pair.value)) continue
					const volumes = pair.value.get('volumes')
					if (!YAML.isSeq(volumes)) continue
					for (const item of volumes.items) {
						if (!YAML.isScalar(item) || typeof item.value !== 'string' || !SOCKET.test(item.value.split(':')[0])) continue
						item.value = [sock, ...item.value.split(':').slice(1)].join(':')
					}
				}
			}
			finalText = emitCompose(edited)
		}
		const dotenv = parseDotEnv(await readFile(join(dir, '.env'), 'utf8').catch(() => ''))
		const files = await composeFileMap(dir)
		const where = whereFor(app, dotenv)
		const granted = new Set(app.permissions ?? [])
		let scanned = appPermissions(finalText, {...where, files})
		const allowLow = granted.has('low-ports')
		if (scanned.some((p) => p.id === 'low-ports') && !allowLow) {
			finalText = dropLowPorts(finalText, where.expand)
			scanned = appPermissions(finalText, {...where, files})
		}
		finalText = await placeHostPorts(app, finalText, where.expand)
		scanned = appPermissions(finalText, {...where, files})
		const refusedHit = scanned.find((p) => p.id === 'refused')
		if (refusedHit) throw new RpcError('FORBIDDEN', `${app.name} asks for folders this server never gives an app: ${refusedHit.what.join(', ')}.`)
		const extra = [...new Set(scanned.map((p) => p.id))].filter((id) => PERMISSIONS[id] && !granted.has(id))
		if (extra.length) throw new RpcError('FORBIDDEN', `${app.name} asks for more access than was granted (${extra.map((id) => PERMISSIONS[id].label.toLowerCase()).join(', ')}).`)
		const low = scanned.find((p) => p.id === 'low-ports')
		if (low && allowLow && firewall?.lowPorts) await firewall.lowPorts(Math.min(...low.what.map(Number)))
		if ((app.permissions ?? []).includes('publish')) finalText = await attachPublish(finalText, app)
		if (lanIdentityWanted(app.lanIdentity)) {
			const link = await currentLanLink()
			if (!link.ok) throw new RpcError('PRECONDITION_FAILED', link.reason)
			app.lanMacvlan = app.lanMacvlan || macvlanName(app.id)
			if (src.web?.service) app.lanWeb = src.web.service
			finalText = rewriteAppLanCompose(finalText, {appId: app.id, lanIdentity: true, macvlan: app.lanMacvlan, iface: link.iface, webService: app.lanWeb || src.web?.service || null, lanName: app.lanName || ''})
			if (!prepared.internalPort && positivePort(app.port)) {
				const edited = YAML.parseDocument(finalText)
				if (edited.errors.length) throw edited.errors[0]
				const services = edited.get('services')
				const webName = src.web?.service && YAML.isMap(services) && services.has(src.web.service) ? src.web.service : YAML.isMap(services) && services.items.length === 1 ? pairKey(services.items[0]) : YAML.isMap(services) && services.has('web') ? 'web' : null
				const svc = webName && YAML.isMap(services) ? services.get(webName) : null
				if (YAML.isMap(svc)) {
					const loop = reserved[cursor] ?? await allocateLoopback(app.id, used, keep)
					appendPort(svc, `127.0.0.1:${loop}:${app.port}`)
					prepared.internalPort = loop
					finalText = emitCompose(edited)
				}
			}
		} else finalText = rewriteAppLanCompose(finalText, {appId: app.id, lanIdentity: false})
		prepared.text = finalText
		await writeFile(join(dir, 'compose.omarchy.yml'), prepared.text, {mode: 0o600})
		await createBindSources(app, prepared.text)
		if (prepared.mcpInternalPort) app.mcpInternalPort = prepared.mcpInternalPort
		else delete app.mcpInternalPort
		return prepared.internalPort
	}

	const satisfied = (need) => state.apps.some((a) => a.state !== 'error' && (a.id === need || (a.implements ?? []).includes(need)))

	function whereFor(app, dotenv = {}) {
		const folderIds = app.folderIds ?? (Array.isArray(app.folders) ? app.folders.map((f) => f.id) : [])
		const folders = app.folders && !Array.isArray(app.folders) ? app.folders : undefined
		const env = composeEnv({id: app.id, port: app.port, version: app.version, folderIds, folders, exports: app.exports, libraries: app.libraries, needs: app.needs})
		const merged = {...expandDotEnv(dotenv, {...process.env, ...env}), ...process.env, ...env}
		const placed = Object.values(folders ?? {}).filter((p) => typeof p === 'string')
		const libraries = Object.values(resolvedLibraries(home, appDir(app.id), app.libraries))
		const ask = [...placed, ...libraries].filter((p) => !homeBases(home).some((b) => p === b || p.startsWith(`${b}/`)) && !p.startsWith(`${appDir(app.id)}/`))
		return {
			home,
			cwd: appDir(app.id),
			env: merged,
			expand: (v) => expandVars(String(v), merged).replace(/^\.(?=\/|$)/, appDir(app.id)).replace(/^~(?=\/|$)/, home),
			allowed: [appDir(app.id), join(base, 'shared-root'), ...Object.values(USER_DIRS).map((d) => join(home, d)), ...placed, ...libraries],
			...(ask.length ? {ask} : {}),
		}
	}
	const publishPermission = () => ({id: 'publish', ...PERMISSIONS.publish, what: []})
	async function listingExports(src) {
		const own = src.exports ?? {}
		if (!(await exists(join(src.folder, 'exports.sh')))) return {env: own, text: null, files: null}
		const stage = await mkdtemp(join(base, `.exports-${String(src.id).replace(/[^a-z0-9-]/gi, '') || 'app'}-`))
		try {
			const filter = async (p) => {
				if (p.split('/').includes('.git')) return false
				const st = await lstat(p).catch(() => null)
				if (!st?.isSymbolicLink()) return true
				const target = await realpath(p).catch(() => null)
				const root = await realpath(src.folder).catch(() => src.folder)
				return !!(target && under(target, root))
			}
			await cp(src.folder, stage, {recursive: true, filter})
			const env = await runExports({
				id: src.id,
				port: src.port,
				version: src.version,
				folderIds: src.folderIds,
				folders: src.folders && !Array.isArray(src.folders) ? src.folders : undefined,
				needs: src.needs,
				ownSecretsOnly: true,
			}, stage, {isolate: true})
			const c = await readYaml(stage, COMPOSE_FILES).catch(() => null)
			const text = c ? await readFile(join(stage, c.name), 'utf8').catch(() => null) : null
			const files = await composeFileMap(stage)
			return {env, text, files}
		} finally {
			await rm(stage, {recursive: true, force: true}).catch(() => {})
		}
	}
	async function permissionsOf(src) {
		if (src.system) return systemApps?.permissions(src.id) ?? []
		const c = await readYaml(src.folder, COMPOSE_FILES).catch(() => null)
		if (!c) return src.publish === true ? [publishPermission()] : []
		const dotenv = parseDotEnv(await readFile(join(src.folder, '.env'), 'utf8').catch(() => ''))
		const staged = await listingExports(src)
		const files = staged.files ?? await composeFileMap(src.folder)
		const text = staged.text != null ? staged.text : await readFile(join(src.folder, c.name), 'utf8')
		const perms = appPermissions(text, {...whereFor({...src, exports: {...(src.exports ?? {}), ...staged.env}}, dotenv), files})
		if (src.publish === true && !perms.some((p) => p.id === 'publish')) perms.push(publishPermission())
		return perms
	}
	async function attachPublish(text, app) {
		const doc = YAML.parse(text) ?? {}
		const env = composeEnv(app)
		const expand = (v) => expandVars(String(v), {...process.env, ...env}).replace(/^~(?=\/|$)/, home)
		const lines = []
		const seen = new Set()
		for (const svc of Object.values(doc.services ?? {})) {
			if (!svc || typeof svc !== 'object') continue
			for (const v of svc.volumes ?? []) {
				if (typeof v !== 'string' || !v.includes(':')) continue
				const parts = v.split(':')
				if (parts.length >= 3 && /^(ro|rw|z|Z)$/.test(parts.at(-1))) parts.pop()
				const dest = parts.pop()
				const hostPath = bindHostPath(expand(parts.join(':')), {home, cwd: appDir(app.id)}).replace(/\/+$/, '')
				const container = (expand(dest).replace(/\/+$/, '') || '/').replace(/\/+$/, '') || '/'
				if (!container.startsWith('/') || container.split('/').includes('..')) continue
				if (!under(hostPath, home) || hostPath === home) continue
				if (/[\n\r\t]/.test(container) || /[\n\r\t]/.test(hostPath)) continue
				if (hostPath.slice(home.length).split('/').some((part) => part.startsWith('.'))) continue
				if (refusedMount(hostPath, home)) continue
				const line = `${container}\t${hostPath}`
				if (seen.has(line)) continue
				seen.add(line)
				lines.push(line)
			}
			svc.volumes = [...(svc.volumes ?? []), `${publishSock}:/run/omarchy/publish.sock`, `${publishTokenFile}:/run/omarchy/publish.token:ro`, `${join(appDir(app.id), 'publish.mounts')}:/run/omarchy/publish.mounts:ro`, `${PUBLISH_CLI}:/usr/local/bin/omarchy-publish:ro`]
			const vars = {OMARCHY_PUBLISH_SOCK: '/run/omarchy/publish.sock', OMARCHY_PUBLISH_TOKEN: '/run/omarchy/publish.token', OMARCHY_PUBLISH_MOUNTS: '/run/omarchy/publish.mounts'}
			if (Array.isArray(svc.environment)) {
				svc.environment = svc.environment.filter((e) => !Object.keys(vars).some((k) => String(e).startsWith(`${k}=`)))
				svc.environment.push(...Object.entries(vars).map(([k, val]) => `${k}=${val}`))
			} else svc.environment = {...(svc.environment ?? {}), ...vars}
		}
		await writeFile(join(appDir(app.id), 'publish.mounts'), `${lines.join('\n')}${lines.length ? '\n' : ''}`, {mode: 0o644})
		return YAML.stringify(doc)
	}

	async function folderBytes(folder) {
		if (!folder) return 0
		let total = 0
		const walk = async (dir) => {
			const entries = await readdir(dir, {withFileTypes: true}).catch(() => [])
			for (const entry of entries) {
				const path = join(dir, entry.name)
				if (entry.isDirectory()) await walk(path)
				else if (entry.isFile()) total += (await stat(path).catch(() => ({size: 0}))).size
			}
		}
		await walk(folder)
		return total
	}

	async function imageBytesOf(image) {
		const local = Number(String(await run('podman', ['image', 'inspect', '--format', '{{.Size}}', String(image)]).catch(() => '')).trim())
		if (local > 0) return local
		const raw = await run('podman', ['manifest', 'inspect', String(image)]).catch(() => '')
		try {
			const doc = JSON.parse(String(raw || 'null'))
			const layers = Array.isArray(doc?.layers) ? doc.layers : []
			const sum = layers.reduce((total, layer) => total + (Number(layer?.size) || 0), 0)
			if (sum > 0) return sum
		} catch {
			return 0
		}
		return 0
	}

	async function installImageBytes(plan) {
		let total = 0
		for (const src of plan) {
			const known = Number(src.size ?? src.imageBytes ?? 0)
			if (known > 0) {
				total += known
				continue
			}
			const folder = src.folder
			const file = folder ? await readFirst(folder, ['compose.omarchy.yml', ...COMPOSE_FILES]).catch(() => null) : null
			const text = file?.text ?? ''
			let images = []
			try {
				const doc = YAML.parse(text) ?? {}
				images = Object.values(doc.services ?? {}).map((service) => service?.image).filter(Boolean)
			} catch {
				images = []
			}
			if (!images.length) {
				const built = await folderBytes(folder)
				if (built > 0) {
					total += built
					continue
				}
				if (src.system) continue
				return 0
			}
			for (const image of images) {
				const size = await imageBytesOf(image)
				if (size > 0) total += size
				else {
					const fallback = await folderBytes(folder)
					if (!(fallback > 0)) return 0
					total += fallback
				}
			}
		}
		return total
	}

	function installProposal(plan, imageBytes) {
		if (imageBytes > 0) return installClaims({imageBytes})
		if (plan.length && plan.every((src) => src.system)) return {claims: []}
		return installClaims({imageBytes})
	}

	async function installPlan(id) {
		const src = await findInRegistry(id)
		if (!src) throw new RpcError('NOT_FOUND', 'That app isn’t in your stores')
		const plan = []
		for (const need of [...(src.needs ?? []), id]) {
			if (need !== id && satisfied(need)) continue
			const s = await findInRegistry(need)
			if (!s) throw new RpcError('NOT_FOUND', `${src.name} needs ${need}, which isn’t in your stores`)
			if (s.unsupported) throw new RpcError('PRECONDITION_FAILED', `${s.name} can’t be installed here yet. ${s.unsupported}`)
			plan.push(s)
		}
		return plan
	}

	async function chosenLibraries(input, plan, local) {
		const out = new Map()
		for (const f of Array.isArray(input?.folders) ? input.folders : []) {
			const spec = librarySpec(f?.id)
			if (!spec || (f?.inside !== true && !f?.path)) continue
			const src = plan.find((p) => p.id === f?.appId)
			if (!src) continue
			const bucket = out.get(src.id) ?? {}
			if (f.inside === true) bucket[spec[0]] = 'inside'
			else {
				const path = String(f.path).replace(/\/+$/, '')
				if (!local) {
					if (!folderAllowed(path, home)) throw new RpcError('BAD_REQUEST', `${src.name} can’t use ${path}: pick a folder inside your home folder (not a hidden one).`)
					bucket[spec[0]] = path
				} else {
					const checked = await checkPlacedFolder(path, home)
					if (!checked.ok) {
						if (checked.reason === 'symlink') throw new RpcError('BAD_REQUEST', `${path} leads outside your home folder, so ${src.name} can’t use it.`)
						if (checked.reason === 'missing') throw new RpcError('BAD_REQUEST', `${path} isn’t a folder.`)
						throw new RpcError('BAD_REQUEST', `${src.name} can’t use ${path}: pick a folder inside your home folder (not a hidden one).`)
					}
					bucket[spec[0]] = checked.path
				}
			}
			out.set(src.id, bucket)
		}
		return out
	}

	async function install(input, ctx) {
		const target = installTargetId(input?.target)
		if (target === false) throw new RpcError('BAD_REQUEST', 'That computer can’t take this install.')
		const id = String(input?.appId ?? '')
		if (target) {
			if (typeof forwardInstall !== 'function') throw new RpcError('PRECONDITION_FAILED', 'That computer can’t take this install yet.')
			await ready
			const place = await appHost(target).catch(() => null)
			if (place?.guestOf) input = {...input, lanIdentity: false}
			if (lanIdentityWanted(input?.lanIdentity) && place && !place.server && place.connectorCurrent === false) {
				throw new RpcError('PRECONDITION_FAILED', `Update the connector on ${place.name || 'that computer'}, then install again.`)
			}
			const plan = await installPlan(id)
			const granted = new Set(Array.isArray(input?.grant) ? input.grant.map(String) : [])
			const libraryMap = await chosenLibraries(input, plan, false)
			const placed = new Map()
			for (const f of Array.isArray(input?.folders) ? input.folders : []) {
				const src = plan.find((p) => p.id === f?.appId)
				if (!src || !(src.folders ?? []).some((c) => c.id === f.id) || !f.path) continue
				const path = String(f.path).replace(/\/+$/, '')
				if (!folderAllowed(path, home)) throw new RpcError('BAD_REQUEST', `${src.name} can’t use ${path}: pick a folder inside your home folder (not a hidden one).`)
				let probe = path
				while (!(await exists(probe))) probe = probe.slice(0, probe.lastIndexOf('/')) || '/'
				const real = await realpath(probe)
				if (real !== probe && !folderAllowed(join(real, path.slice(probe.length)), home)) throw new RpcError('BAD_REQUEST', `${path} leads outside your home folder, so ${src.name} can’t use it.`)
				if ((await exists(path)) && !(await stat(path)).isDirectory()) throw new RpcError('BAD_REQUEST', `${path} isn’t a folder.`)
				placed.set(`${src.id}/${f.id}`, path)
			}
			const payload = []
			for (const src of plan) {
				if (src.system) throw new RpcError('PRECONDITION_FAILED', `${src.name} installs on this server only.`)
				const file = src.folder ? await readFirst(src.folder, COMPOSE_FILES) : null
				const compose = file?.text ?? ''
				if (!compose || compose.length > 200_000 || compose.includes('\0')) throw new RpcError('PRECONDITION_FAILED', `${src.name} has no compose file this computer can install.`)
				const folderIds = (src.folders ?? []).map((f) => f.id)
				const folders = Object.fromEntries(folderIds.filter((fid) => placed.has(`${src.id}/${fid}`)).map((fid) => [fid, placed.get(`${src.id}/${fid}`)]))
				const libraries = libraryMap.get(src.id)
				const perms = await permissionsOf({...src, folderIds, folders, libraries})
				const refused = perms.find((p) => p.id === 'refused')
				if (refused) throw new RpcError('FORBIDDEN', `${src.name} asks for folders this server never gives an app: ${refused.what.join(', ')}.`)
				const missing = perms.map((p) => p.id).filter((p) => !granted.has(p))
				if (missing.length) throw new RpcError('PRECONDITION_FAILED', `Installing needs your permission: ${missing.map((p) => PERMISSIONS[p].label.toLowerCase()).join(', ')}.`)
				const dotenv = src.folder ? await readFile(join(src.folder, '.env'), 'utf8').catch(() => '') : ''
				const exported = (await listingExports({...src, folderIds, folders, libraries})).env
				const env = composeEnv({id: src.id, port: src.port, version: src.version, folderIds, folders, libraries, needs: src.needs, exports: {...(src.exports ?? {}), ...exported}})
				payload.push({appId: src.id, name: src.name, version: src.version ?? '', icon: src.icon ?? '', compose, dotenv, env, folders, folderIds, ...(libraries ? {libraries} : {}), web: src.web ?? null, mcp: src.mcp ?? null, shared: !!src.shared, publish: src.publish === true, port: src.port, path: typeof src.path === 'string' ? src.path : '', ...(lanIdentityWanted(input?.lanIdentity) && src.id === id ? {lanIdentity: true, lanName: chosenAppLanName(id, input?.lanName, place?.hostname || '')} : {})})
			}
			if (lanIdentityWanted(input?.lanIdentity)) {
				const destHost = place?.hostname || ''
				const chosen = chosenAppLanName(id, input?.lanName, destHost)
				if (hostnameTaken(chosen, destHost)) throw new RpcError('PRECONDITION_FAILED', LAN_NAME_TAKEN)
				const taken = (await remoteApps().catch(() => [])).some((app) => app && app.computerId === target && app.id !== id && lanIdentityWanted(app.lanIdentity) && publishedLanName(app, destHost) === chosen)
				if (taken) throw new RpcError('PRECONDITION_FAILED', LAN_NAME_USED)
			}
			await forwardInstall(target, {apps: payload, grant: [...granted], home})
			return true
		}
		const held = new Map()
		let handedOff = false
		const hold = (appId) => {
			if (!appId || held.has(appId) || busy.has(appId)) return
			const token = {state: 'installing', progress: 0}
			busy.set(appId, token)
			held.set(appId, token)
		}
		const releaseHeld = () => {
			if (handedOff) return
			for (const appId of held.keys()) busy.delete(appId)
			held.clear()
		}
		hold(id)
		try {
		await ready
		const installLocked = async () => {
			try {
			hold(id)
			if (stateDamaged) throw new RpcError('PRECONDITION_FAILED', 'apps.json is damaged and was left unchanged.')
			if (state.apps.some((a) => a.id === id && a.state !== 'error')) throw new RpcError('CONFLICT', 'That app is already installed')
			const plan = await installPlan(id)
			for (const src of plan) hold(src.id)
			if (plan.some((src) => !src.system)) {
				if (!(await engineAvailable())) throw new RpcError('PRECONDITION_FAILED', 'Apps need Podman. Run the installer again to add it.')
				const h = await engineHealth({fresh: true})
				if (!h.ok) throw new RpcError('PRECONDITION_FAILED', h.message)
			}
			if (plan.some((src) => src.system) && !systemApps) throw new RpcError('PRECONDITION_FAILED', 'This server can’t install system apps')
			const ports = new Set()
			for (const src of plan) {
				if (!src.port) continue
				const refusal = portRefusal(src.name, src.port)
				if (refusal) throw new RpcError('PRECONDITION_FAILED', refusal)
				if (ports.has(src.port) || state.apps.some((a) => a.port === src.port && a.state !== 'error') || !(await portFree(src.port))) throw new RpcError('CONFLICT', `Port ${src.port} is already in use, so ${src.name} can’t be installed`)
				ports.add(src.port)
			}
			const planPorts = new Map()
			for (const src of plan) {
				if (src.system) continue
				const clash = await fixedPortConflict(src, planPorts)
				if (clash) throw new RpcError('CONFLICT', clash)
			}
			const libraryMap = await chosenLibraries(input, plan, true)
			const placed = new Map()
			for (const f of Array.isArray(input?.folders) ? input.folders : []) {
				const src = plan.find((p) => p.id === f?.appId)
				if (!src || !(src.folders ?? []).some((c) => c.id === f.id) || !f.path) continue
				const path = String(f.path).replace(/\/+$/, '')
				const checked = await checkPlacedFolder(path, home)
				if (!checked.ok) {
					if (checked.reason === 'symlink') throw new RpcError('BAD_REQUEST', `${path} leads outside your home folder, so ${src.name} can’t use it.`)
					if (checked.reason === 'missing') throw new RpcError('BAD_REQUEST', `${path} isn’t a folder.`)
					throw new RpcError('BAD_REQUEST', `${src.name} can’t use ${path}: pick a folder inside your home folder (not a hidden one).`)
				}
				placed.set(`${src.id}/${f.id}`, checked.path)
			}
			for (const path of placed.values()) if (folderNeedsCreate(path, home)) await mkdir(path, {recursive: true})
			for (const libs of libraryMap.values()) for (const value of Object.values(libs ?? {})) {
				if (typeof value === 'string' && value.startsWith('/') && folderNeedsCreate(value, home)) await mkdir(value, {recursive: true})
			}
			const granted = new Set(Array.isArray(input?.grant) ? input.grant.map(String) : [])
			const needs = new Map()
			for (const src of plan) {
				const folderIds = (src.folders ?? []).map((f) => f.id)
				const folders = Object.fromEntries(folderIds.filter((fid) => placed.has(`${src.id}/${fid}`)).map((fid) => [fid, placed.get(`${src.id}/${fid}`)]))
				const perms = await permissionsOf({...src, folderIds, folders, libraries: libraryMap.get(src.id)})
				const refused = perms.find((p) => p.id === 'refused')
				if (refused) throw new RpcError('FORBIDDEN', `${src.name} asks for folders this server never gives an app: ${refused.what.join(', ')}.`)
				needs.set(src.id, perms.map((p) => p.id))
			}
			if ([...granted].some((id) => OWNER_ONLY_GRANTS.has(id)) && ctx?.ownerReviewed !== true && !isOwner(ctx)) throw new RpcError('FORBIDDEN', 'Only the server’s owner can grant that access to an app')
			const failedSelf = state.apps.find((a) => a.id === id && a.state === 'error')
			const retryLan = input?.lanIdentity == null && lanIdentityWanted(failedSelf?.lanIdentity)
			const wantLan = lanIdentityWanted(input?.lanIdentity) || retryLan
			let lanHost = ''
			let resourceJob = null
			try {
			lanHost = wantLan ? await claimChosenLanName(id, retryLan && input?.lanName == null ? failedSelf.lanName : input?.lanName) : ''
			if (wantLan) await assertAppLanIdentity(id, plan.find((src) => src.id === id)?.name)
			const missing = [...new Set([...needs.values()].flat())].filter((p) => !granted.has(p))
			if (missing.length) throw new RpcError('PRECONDITION_FAILED', `Installing needs your permission: ${missing.map((p) => PERMISSIONS[p].label.toLowerCase()).join(', ')}.`)
			if (resourceGate && !input?.resourceResume) {
				const imageBytes = await installImageBytes(plan)
				resourceJob = await resourceGate.hold({operation: 'app.install', machineId: 'server', ...installProposal(plan, imageBytes)}, () => install({...input, resourceResume: true}, ctx))
			}
			let cleared = false
			for (const src of plan) {
				const failed = state.apps.find((a) => a.id === src.id && a.state === 'error')
				if (!failed) continue
				if (await exists(join(appDir(src.id), 'compose.omarchy.yml'))) await compose(failed, 'down', '--remove-orphans').catch(() => {})
				await removeAppDir(src.id)
				await oidc?.removeAppClient(src.id).catch(() => {})
				state.apps = state.apps.filter((a) => a !== failed)
				cleared = true
			}
			if (cleared) await save()
			const wantOidc = input?.oidc === true
			const oidcIssuerHint = typeof input?.oidcIssuerUrl === 'string' ? input.oidcIssuerUrl.trim() : ''
			const queued = plan.map((src) => {
				const leftover = state.apps.find((a) => a.id === src.id && a.state === 'error')
				if (leftover) state.apps = state.apps.filter((a) => a !== leftover)
				const oidcSpec = wantOidc && src.id === id && !src.system ? resolveAppOidcSpec(src.id, src.manifestOidc) : null
				const app = {id: src.id, name: src.name, version: src.version, icon: src.icon, port: src.port, path: appPath(src.path), defaultUsername: src.defaultUsername, defaultPassword: src.defaultPassword, deterministicPassword: src.deterministicPassword, ...(src.requiresHttps ? {requiresHttps: true} : {}), ...(src.web?.https ? {internalHttps: true} : {}), ...(src.openPorts?.length ? {openPorts: src.openPorts} : {}), ...(src.mcp ? {mcp: src.mcp} : {}), ...(src.manifestOidc ? {manifestOidc: src.manifestOidc} : {}), ...(oidcSpec ? {oidc: {enabled: true, mode: oidcSpec.mode}} : {}), ...(src.store ? {store: src.store} : {}), ...(src.implements?.length ? {implements: src.implements} : {}), ...(src.needs?.length ? {needs: src.needs} : {}), ...(src.folders?.length ? {folderIds: src.folders.map((f) => f.id), folders: Object.fromEntries(src.folders.filter((f) => placed.has(`${src.id}/${f.id}`)).map((f) => [f.id, placed.get(`${src.id}/${f.id}`)]))} : {}), ...(libraryMap.get(src.id) ? {libraries: libraryMap.get(src.id)} : {}), installedAt: Date.now(), state: 'installing', permissions: needs.get(src.id) ?? [], ownSecretsOnly: true, ...(wantLan && src.id === id ? {lanIdentity: true, lanMacvlan: macvlanName(src.id), lanName: lanHost, ...(src.web?.service ? {lanWeb: src.web.service} : {})} : {})}
				state.apps.push(app)
				busy.set(app.id, {state: 'installing', progress: 0})
				return {src, app}
			})
			await save()
			releaseLanName(id, lanHost)
			lanHost = ''
			handedOff = true
			held.clear()
			const work = (async () => {
				let broken = null
				for (const {src, app} of queued) {
					if (broken) {
						Object.assign(app, {state: 'error', error: `Couldn’t install ${broken}, which this app needs.`})
						busy.delete(app.id)
						continue
					}
					busy.set(app.id, {state: 'installing', progress: 5})
					if (src.system) {
						try {
							app.system = true
							app.store = BUILTIN_STORE
							app.internalPort = await systemPortFor(app)
							busy.set(app.id, {state: 'installing', progress: 20})
							await systemApps.install(app)
							markStarted(app.id)
							await openGateways(app)
							delete app.state
							delete app.error
						} catch (error) {
							Object.assign(app, {state: 'error', error: error.message})
							broken = app.name
						} finally {
							busy.delete(app.id)
							await save().catch(() => {})
						}
						continue
					}
					try {
						await sharedRoot()
						app.internalPort = await placeApp(src, app)
						if (app.oidc?.enabled) {
							try {
								await writeOidcOverlay(app, await resolveSpecForApp(app, src), {issuerHint: oidcIssuerHint})
							} catch (oidcErr) {
								console.error(`[omarchyd] oidc setup for ${app.id} failed:`, oidcErr?.message ?? oidcErr)
								delete app.oidc
								oidcRuntimeVars.delete(app.id)
								await rm(oidcFile(app.id), {force: true}).catch(() => {})
								await oidc?.removeAppClient(app.id).catch(() => {})
							}
						}
						await prepareOwnership(app)
						busy.set(app.id, {state: 'installing', progress: 15})
						await pullApp(app)
						busy.set(app.id, {state: 'installing', progress: 85})
						if (app.lanIdentity) await ensureAppMacvlan(app)
						await compose(app, 'up', '-d', '--remove-orphans')
						if (app.lanIdentity) await attachAppMacvlan(app)
						markStarted(app.id)
						await openGateways(app)
						delete app.state
						delete app.error
					} catch (error) {
						if (app.lanIdentity) await dropAppMacvlan(app)
						if (app.oidc?.enabled) await oidc?.removeAppClient(app.id).catch(() => {})
						Object.assign(app, {state: 'error', error: error.message})
						broken = app.name
					} finally {
						busy.delete(app.id)
						await save().catch(() => {})
					}
				}
			})()
			if (resourceJob) work.finally(() => resourceGate.finish(resourceJob).catch(() => {}))
			if (input?.resourceResume) await work
			return true
			} catch (error) {
				releaseLanName(id, lanHost)
				if (resourceJob) await resourceGate.finish(resourceJob).catch(() => {})
				throw error
			}
			} catch (error) {
				releaseHeld()
				throw error
			}
		}
		if (input?.resourceResume) return installLocked()
		return await lock(`install:${id}`, installLocked)
		} catch (error) {
			releaseHeld()
			throw error
		}
	}

	async function update(input, ctx) {
		await ready
		const app = findInstalled(String(input?.appId ?? ''))
		if (app.system) throw new RpcError('PRECONDITION_FAILED', `${app.name} is updated with the rest of the system (Omarchy’s updates).`)
		if (busy.has(app.id)) throw new RpcError('CONFLICT', `${app.name} is busy`)
		busy.set(app.id, {state: 'updating', progress: 0})
		let src
		let wants
		try {
			src = await findInRegistry(app.id)
			if (!src) throw new RpcError('NOT_FOUND', 'That app is no longer in your stores')
			const wantsPerms = await permissionsOf({...src, folderIds: app.folderIds, folders: app.folders && !Array.isArray(app.folders) ? app.folders : undefined, libraries: app.libraries})
			const refused = wantsPerms.find((p) => p.id === 'refused')
			if (refused) throw new RpcError('FORBIDDEN', `${src.name} asks for folders this server never gives an app: ${refused.what.join(', ')}.`)
			wants = wantsPerms.map((p) => p.id)
			if (!Array.isArray(app.permissions)) {
				const dir = appDir(app.id)
				const installed = await readFile(join(dir, 'compose.omarchy.yml'), 'utf8').catch(() => '')
				if (!installed) app.permissions = []
				else {
					const dotenv = parseDotEnv(await readFile(join(dir, '.env'), 'utf8').catch(() => ''))
					const files = await composeFileMap(dir)
					app.permissions = appPermissions(installed, {...whereFor(app, dotenv), files}).map((p) => p.id).filter((id) => id !== 'refused' && PERMISSIONS[id])
				}
			}
			const extra = wants.filter((p) => !app.permissions.includes(p) && !(Array.isArray(input?.grant) && input.grant.includes(p)))
			if (extra.length) throw new RpcError('PRECONDITION_FAILED', `This update asks for more access (${extra.map((p) => PERMISSIONS[p].label.toLowerCase()).join(', ')}). Uninstall and install it again to allow that.`)
			const adding = (Array.isArray(input?.grant) ? input.grant.map(String) : []).filter((p) => wants.includes(p) && !app.permissions.includes(p))
			if (adding.some((id) => OWNER_ONLY_GRANTS.has(id)) && !isOwner(ctx)) throw new RpcError('FORBIDDEN', 'Only the server’s owner can grant that access to an app')
			for (const p of adding) app.permissions.push(p)
			if (src.folders?.length) app.folderIds = [...new Set([...(app.folderIds ?? []), ...src.folders.map((f) => f.id)])]
		} catch (error) {
			busy.delete(app.id)
			throw error
		}
		busy.set(app.id, {state: 'updating', progress: 10})
		let step = 'getting its files ready'
		const previousMcpPort = app.mcpInternalPort
		const previousHostPorts = {portMoves: app.portMoves, hostPorts: app.hostPorts}
		const composePath = join(appDir(app.id), 'compose.omarchy.yml')
		const previousCompose = await readFile(composePath).catch(() => null)
		const previousExports = app.exports
		const usbPath = usbFile(app.id)
		const previousUsb = await readFile(usbPath).catch(() => null)
		const oidcPath = oidcFile(app.id)
		const previousOidc = await readFile(oidcPath).catch(() => null)
		let switched = false
		let usbWritten = false
		let oidcWritten = false
		let wasStopped = false
		try {
			wasStopped = (await liveState(app)) === 'stopped'
			const internalPort = await placeApp(src, app)
			await writeUsbOverlay(app)
			usbWritten = true
			if (app.oidc?.enabled) {
				await writeOidcOverlay(app, await resolveSpecForApp(app, src))
				oidcWritten = true
			}
			await prepareOwnership(app)
			step = 'downloading the new version'
			busy.set(app.id, {state: 'updating', progress: 25})
			await pullApp(app)
			step = 'starting the new version'
			busy.set(app.id, {state: 'updating', progress: 85})
			closeGateway(app.id)
			app.internalPort = internalPort
			switched = true
			if (wasStopped) await compose(app, 'up', '--no-start', '--remove-orphans')
			else {
				await compose(app, 'up', '-d', '--remove-orphans')
				if (app.lanIdentity) await attachAppMacvlan(app)
				markStarted(app.id)
			}
			app.permissions = [...new Set([...app.permissions, ...wants])]
			const nextPorts = (src.openPorts ?? []).map((p) => app.portMoves?.[p] ?? p)
			for (const p of app.openPorts ?? []) if (!nextPorts.includes(p)) await firewall?.close(p)
			if (nextPorts.length) app.openPorts = nextPorts
			else delete app.openPorts
			Object.assign(app, {version: src.version, name: src.name, icon: src.icon, path: appPath(src.path), requiresHttps: src.requiresHttps || undefined, internalHttps: src.web?.https || undefined})
			if (src.mcp) app.mcp = src.mcp
			else delete app.mcp
			if (src.manifestOidc) app.manifestOidc = src.manifestOidc
			else delete app.manifestOidc
			if (src.needs?.length) app.needs = src.needs
			else delete app.needs
			delete app.state
			delete app.error
		} catch (error) {
			if (!switched) {
				for (const [k, v] of Object.entries(previousHostPorts)) {
					if (v === undefined) delete app[k]
					else app[k] = v
				}
				if (previousMcpPort) app.mcpInternalPort = previousMcpPort
				else delete app.mcpInternalPort
			}
			if (previousCompose) await writeFile(composePath, previousCompose, {mode: 0o600}).catch(() => {})
			else await rm(composePath, {force: true}).catch(() => {})
			if (usbWritten) {
				if (previousUsb) await writeFile(usbPath, previousUsb, {mode: 0o600}).catch(() => {})
				else await rm(usbPath, {force: true}).catch(() => {})
			}
			if (oidcWritten) {
				if (previousOidc) await writeFile(oidcPath, previousOidc, {mode: 0o600}).catch(() => {})
				else await rm(oidcPath, {force: true}).catch(() => {})
			}
			if (previousExports === undefined) delete app.exports
			else app.exports = previousExports
			if (error instanceof RpcError) throw error
			console.error(`[omarchyd] updating ${app.id}:`, error)
			const detail = String(error.message ?? error).replace(/\s+/g, ' ').trim().slice(-300)
			throw new RpcError('BAD_GATEWAY', `Couldn’t update ${app.name} while ${step}: ${detail}`)
		} finally {
			await openGateways(app).catch((e) => console.error(`[omarchyd] reopening ${app.id}:`, e.message))
			busy.delete(app.id)
			await save().catch(() => {})
		}
		return true
	}

	async function remoteOf(appId) {
		const remote = (await remoteApps().catch(() => [])).find((app) => app && app.id === appId)
		if (!remote) throw new RpcError('NOT_FOUND', 'That app isn’t installed')
		return remote
	}
	async function controlRemote(app, verb) {
		if (typeof callAgent !== 'function') throw new RpcError('PRECONDITION_FAILED', 'That computer can’t control this app yet.')
		const host = await placeOf(app.computerId)
		if (!host?.online) throw new RpcError('PRECONDITION_FAILED', `${host?.name || 'That computer'} is offline.`)
		const timeout = verb === 'state' ? 20_000 : verb === 'logs' ? 60_000 : 180_000
		try {
			return await callAgent(host.id, 'app-control', {appId: app.id, verb}, timeout)
		} catch (error) {
			if (/unknown action/i.test(String(error?.message ?? ''))) throw new RpcError('PRECONDITION_FAILED', `Update the connector on ${host.name}, then try again.`)
			throw error
		}
	}
	async function remoteOn(appId, agentId) {
		await ready
		const remote = (await remoteApps().catch(() => [])).find((app) => app && app.id === appId && app.computerId === agentId)
		return !!remote
	}
	async function physicalAgent(computerId) {
		const host = await placeOf(computerId)
		if (host.server || host.container || host.guestOf) throw new RpcError('PRECONDITION_FAILED', 'USB sticks attach to an app on a physical computer.')
		if (!host.online) throw new RpcError('PRECONDITION_FAILED', `${host.name || 'That computer'} is offline.`)
		if (typeof callAgent !== 'function') throw new RpcError('PRECONDITION_FAILED', 'Update the connector on that computer, then try again.')
		return host
	}
	function remoteUsbError(error, host) {
		if (error instanceof RpcError) throw error
		if (/unknown action/i.test(String(error?.message ?? ''))) throw new RpcError('PRECONDITION_FAILED', `Update the connector on ${host?.name || 'that computer'}, then try again.`)
		throw error
	}
	async function remoteUsbInventory(computerId) {
		await ready
		const host = await physicalAgent(computerId)
		let data
		try {
			data = await callAgent(host.id, 'app-usb', {verb: 'list'}, 20_000)
		} catch (error) {
			remoteUsbError(error, host)
		}
		const devices = Array.isArray(data?.devices) ? data.devices : []
		const rows = (await remoteApps().catch(() => [])).filter((app) => app && app.computerId === host.id)
		const bindings = rows.map((app) => ({
			kind: 'app',
			id: app.id,
			name: app.name,
			devices: app.usbDevices ?? [],
			running: app.state === 'running',
			liveIds: app.usbApplied ?? [],
		}))
		return {devices, bindings}
	}
	async function applyRemoteUsb(host, app) {
		const ids = (app.usbDevices ?? []).map((d) => d.id)
		try {
			return await callAgent(host.id, 'app-usb', {verb: 'apply', appId: app.id, devices: ids}, 60_000)
		} catch (error) {
			remoteUsbError(error, host)
		}
	}
	async function remoteUsbBind(computerId, appId, deviceId) {
		await ready
		const host = await physicalAgent(computerId)
		const remote = (await remoteApps().catch(() => [])).find((app) => app && app.id === appId && app.computerId === host.id)
		if (!remote) throw new RpcError('NOT_FOUND', 'That app isn’t installed on that computer')
		if (busy.has(remote.id)) throw new RpcError('CONFLICT', `${remote.name} is busy`)
		const {devices, bindings} = await remoteUsbInventory(computerId)
		const rec = (devices ?? []).find((d) => d.id === deviceId && d.path)
		if (!rec) throw new RpcError('PRECONDITION_FAILED', 'Plug that stick in, then try again')
		const current = (bindings ?? []).find((g) => (g.devices ?? []).some((d) => d.id === deviceId))
		if (current && current.id === appId) return {needsRestart: false}
		if (current) throw new RpcError('CONFLICT', `That stick is already used by ${current.name}`)
		const usbDevices = [...(remote.usbDevices ?? []), {id: rec.id, name: rec.name, vendorId: rec.vendorId, productId: rec.productId, serial: rec.serial ?? null, path: rec.path}]
		const running = remote.state === 'running'
		let applied = remote.usbApplied ?? []
		if (!running) {
			const wrote = await applyRemoteUsb(host, {...remote, usbDevices})
			applied = Array.isArray(wrote?.applied) ? wrote.applied : usbDevices.map((d) => d.id)
		}
		await rememberRemoteApp(host.id, {...remote, usbDevices, usbApplied: applied})
		return {needsRestart: running, ...(running ? {message: `Restart ${remote.name} to use this stick.`} : {})}
	}
	async function remoteUsbUnbind(computerId, deviceId) {
		await ready
		const host = await physicalAgent(computerId)
		const rows = (await remoteApps().catch(() => [])).filter((app) => app && app.computerId === host.id)
		const remote = rows.find((app) => (app.usbDevices ?? []).some((d) => d.id === deviceId))
		if (!remote) return {needsRestart: false}
		if (busy.has(remote.id)) throw new RpcError('CONFLICT', `${remote.name} is busy`)
		const usbDevices = (remote.usbDevices ?? []).filter((d) => d.id !== deviceId)
		const running = remote.state === 'running'
		let applied = (remote.usbApplied ?? []).filter((id) => id !== deviceId)
		if (!running) {
			const wrote = await applyRemoteUsb(host, {...remote, usbDevices})
			applied = Array.isArray(wrote?.applied) ? wrote.applied : []
		}
		await rememberRemoteApp(host.id, {...remote, usbDevices, usbApplied: applied})
		return {needsRestart: running, ...(running ? {message: `Restart ${remote.name} to apply`} : {})}
	}
	const lifecycle = (args, pending) => async (input) => {
		await ready
		const id = String(input?.appId ?? '')
		const local = state.apps.find((app) => app.id === id)
		if (!local) {
			const remote = await remoteOf(id)
			if (busy.has(remote.id)) throw new RpcError('CONFLICT', `${remote.name} is busy`)
			const verb = {up: 'start', stop: 'stop', restart: 'restart'}[args[0]] ?? ''
			if (!verb) throw new RpcError('BAD_REQUEST', 'Unknown action')
			busy.set(remote.id, {state: pending})
			try {
				let usbApplied = remote.usbApplied
				if ((verb === 'start' || verb === 'restart') && (remote.usbDevices ?? []).length) {
					const host = await placeOf(remote.computerId)
					const wrote = await applyRemoteUsb(host, remote)
					if (Array.isArray(wrote?.applied)) usbApplied = wrote.applied
				}
				const data = await controlRemote(remote, verb)
				const next = data?.state === 'stopped' ? 'stopped' : 'running'
				await rememberRemoteApp(remote.computerId, {...remote, state: next, ...(usbApplied ? {usbApplied} : {})}).catch(() => {})
			} catch (error) {
				if (error instanceof RpcError) throw error
				const detail = String(error?.message ?? error).replace(/\s+/g, ' ').trim().slice(-300)
				throw new RpcError('BAD_GATEWAY', `${remote.name ?? remote.id} couldn’t ${verb}: ${detail}`)
			} finally {
				busy.delete(remote.id)
			}
			return true
		}
		const app = local
		if (busy.has(app.id)) throw new RpcError('CONFLICT', `${app.name} is busy`)
		const verb = {up: 'start', stop: 'stop', restart: 'restart'}[args[0]] ?? pending
		busy.set(app.id, {state: pending})
		try {
			let pluggedIds = null
			if (!app.system && (args[0] === 'up' || args[0] === 'restart')) {
				pluggedIds = await writeUsbOverlay(app)
				if (app.oidc?.enabled) await writeOidcOverlay(app, await resolveSpecForApp(app))
				await protectInstalledAppLan(app)
			}
			if (app.system) await systemApps[verb](app)
			else if (args[0] === 'restart') await compose(app, 'up', '-d', '--force-recreate')
			else await compose(app, ...args)
			if (!app.system && (args[0] === 'up' || args[0] === 'restart') && app.lanIdentity) {
				await ensureAppMacvlan(app)
				await attachAppMacvlan(app)
			}
			if (!app.system && args[0] === 'stop' && app.lanIdentity) await dropAppMacvlan(app)
			if (args[0] === 'up' || args[0] === 'restart') {
				markStarted(app.id)
				if (!app.system) {
					app.usbApplied = pluggedIds ?? []
					await save()
				}
			}
		} catch (error) {
			if (error instanceof RpcError) throw error
			console.error(`[omarchyd] ${verb} ${app.id}:`, error)
			const detail = String(error?.message ?? error).replace(/\s+/g, ' ').trim().slice(-300)
			throw new RpcError('BAD_GATEWAY', `${app.name ?? app.id} couldn’t ${verb}: ${detail}`)
		} finally {
			busy.delete(app.id)
		}
		return true
	}

	const movesDir = join(base, 'moves')
	const movingApps = new Set()
	let transferJobs = null
	function bindJobs(next) {
		transferJobs = next || null
	}
	async function placeOf(id) {
		if (!id || id === 'server') return {id: 'server', name: 'This server', hostname: os.hostname(), online: true, server: true, container: false}
		const host = await appHost(String(id))
		if (!host) throw new RpcError('NOT_FOUND', 'That computer isn’t joined to this server')
		return host
	}
	const samePlace = (a, b) => (a.server && b.server) || (!a.server && !b.server && a.id === b.id)
	async function locateApp(appId, fromHostId) {
		await ready
		const wanted = fromHostId ? await placeOf(fromHostId) : null
		const local = state.apps.find((a) => a.id === appId) ?? null
		const remote = (await remoteApps().catch(() => [])).filter((a) => a && a.id === appId)
		if (wanted?.server) {
			if (!local) throw new RpcError('NOT_FOUND', 'That app isn’t installed')
			return {local, host: wanted}
		}
		if (wanted) {
			const hit = remote.find((a) => a.computerId === wanted.id)
			if (!hit) throw new RpcError('NOT_FOUND', 'That app isn’t installed on that computer')
			return {local: null, remote: hit, host: wanted}
		}
		if (local && remote.length === 0) return {local, host: {id: 'server', name: 'This server', online: true, server: true, container: false}}
		if (!local && remote.length === 1) return {local: null, remote: remote[0], host: await placeOf(remote[0].computerId)}
		throw new RpcError('BAD_REQUEST', 'Say which computer this app is on')
	}
	async function appsUsing(app) {
		const provides = [app.id, ...(app.implements ?? [])]
		const users = []
		for (const other of state.apps) {
			if (other.id === app.id) continue
			const otherNeeds = Array.isArray(other.needs) ? other.needs : ((await findInRegistry(other.id).catch(() => null))?.needs ?? [])
			const needs = otherNeeds.filter((n) => provides.includes(n))
			if (needs.some((n) => !state.apps.some((a) => a.id !== app.id && a.state !== 'error' && (a.id === n || (a.implements ?? []).includes(n))))) users.push(other.name ?? other.id)
		}
		return users
	}
	function destinationAsked(input) {
		if (input?.toHostId == null || input.toHostId === '') throw new RpcError('BAD_REQUEST', 'Say which computer it should move to')
	}
	const RUNTIME_PART = {podman: 'Podman', compose: 'Compose'}
	function runtimeNeeds(missing) {
		const parts = missing.map((id) => RUNTIME_PART[id]).filter(Boolean)
		if (parts.length < 2) return parts[0] || 'Podman'
		return `${parts[0]} and ${parts[1]}`
	}
	async function commandExists(bin) {
		if (!/^[A-Za-z0-9._+-]+$/.test(bin)) return false
		try {
			await run('sh', ['-c', 'command -v "$1"', 'sh', bin], {timeout: 8_000})
			return true
		} catch {
			return false
		}
	}
	async function localRuntimeSetup(name) {
		const podman = await commandExists('podman')
		const compose = await commandExists('docker-compose')
		const missing = []
		if (!podman) missing.push('podman')
		if (!compose) missing.push('compose')
		if (!missing.length) return null
		let pkg = ''
		for (const [id, bin] of [['apt', 'apt-get'], ['dnf', 'dnf'], ['pacman', 'pacman'], ['zypper', 'zypper']]) {
			if (await commandExists(bin)) {
				pkg = id
				break
			}
		}
		return {hostId: 'server', name: name || 'This server', kind: 'runtime', missing, installable: Boolean(serverRuntimeCommandFor(pkg))}
	}
	async function runtimeProbe(host, volumes) {
		if (typeof callAgent !== 'function') return null
		let body
		try {
			body = await callAgent(host.id, 'app-runtime', {volumes: !!volumes}, 20_000)
		} catch (error) {
			if (/Unknown action|doesn’t allow managing|doesn't allow managing/.test(String(error?.message ?? error))) return {hostId: host.id, name: host.name || 'that computer', kind: 'connector'}
			throw error
		}
		if (!body || typeof body !== 'object' || body.ok !== false) return null
		const missing = [...new Set((Array.isArray(body.missing) ? body.missing : []).filter((id) => id === 'podman' || id === 'compose'))]
		if (!missing.length) return null
		return {hostId: host.id, name: host.name || 'that computer', kind: 'runtime', missing}
	}
	function storageRows(body) {
		const places = {}
		const sizes = {}
		const devices = {}
		const reads = {}
		if (!body || typeof body !== 'object' || Array.isArray(body)) return {places, sizes, devices, reads, home: ''}
		for (const row of Array.isArray(body.places) ? body.places : []) if (row?.id) places[row.id] = row
		for (const row of Array.isArray(body.sizes) ? body.sizes : []) {
			if (!row?.id) continue
			sizes[row.id] = row.bytes
			if (row.readable === true || row.readable === false) reads[row.id] = row.readable
		}
		for (const row of Array.isArray(body.devices) ? body.devices : []) if (row?.id) devices[row.id] = row
		const reportedHome = typeof body.home === 'string' && body.home.startsWith('/') ? body.home.replace(/\/+$/, '') : ''
		return {places, sizes, devices, reads, home: reportedHome}
	}
	async function localStorageReport(query) {
		const places = []
		for (const item of query.destPlaces) places.push({id: item.id, ...(await probePlace(item.path, (path) => refusedMount(path, home)))})
		const sizes = []
		for (const item of query.source) {
			const read = await folderRead(item.path)
			sizes.push({id: item.id, bytes: read.bytes, readable: read.readable})
		}
		const devices = []
		if (query.destDevices.length) {
			const listed = await listHostUsb().catch(() => [])
			for (const item of query.destDevices) devices.push(deviceReport(item.id, item.device, listed))
		}
		return {places, sizes, devices, home: typeof home === 'string' ? home.replace(/\/+$/, '') : ''}
	}
	function plainHome(reportedHome) {
		const base = String(reportedHome ?? '').replace(/\/+$/, '')
		return base.startsWith('/') && base !== '/' ? [base] : []
	}
	function outsideHomePath(path, reportedHome, resolveHome) {
		const cleaned = String(path ?? '').replace(/\/+$/, '')
		if (!cleaned.startsWith('/') || cleaned === '/') return false
		const bases = resolveHome ? homeBases(reportedHome) : plainHome(reportedHome)
		if (!bases.length || refusedMount(cleaned, reportedHome)) return false
		return !bases.some((base) => cleaned === base || cleaned.startsWith(`${base}/`))
	}
	function hostFileGrants(choice, attachments, reportedHome, resolveHome = false) {
		if (choice !== 'copy' && choice !== 'relocate') return []
		const paths = []
		for (const item of attachments ?? []) {
			const path = typeof item?.path === 'string' ? item.path.replace(/\/+$/, '') : ''
			if (!outsideHomePath(path, reportedHome, resolveHome) || paths.includes(path)) continue
			paths.push(path)
		}
		if (!paths.length) return []
		const spec = PERMISSIONS['host-files']
		return [{id: 'host-files', label: spec.label, detail: spec.detail, what: paths}]
	}
	async function askStorage(host, query) {
		if (!query.source.length && !query.destPlaces.length && !query.destDevices.length) return {places: [], sizes: [], devices: []}
		if (host?.server) return localStorageReport(query)
		if (typeof callAgent !== 'function' || !host?.id) return {places: [], sizes: [], devices: []}
		try {
			const body = await callAgent(host.id, 'app-storage-check', {
				...(query.destPlaces.length ? {places: query.destPlaces} : {}),
				...(query.source.length ? {sizes: query.source} : {}),
				...(query.destDevices.length ? {devices: query.destDevices} : {}),
			}, 60_000)
			return body && typeof body === 'object' ? body : {places: [], sizes: [], devices: []}
		} catch {
			return {places: [], sizes: [], devices: []}
		}
	}
	async function storageReport(sourceHost, destHost, choice, lent, destinations) {
		const typed = destinations && typeof destinations === 'object' && !Array.isArray(destinations) ? destinations : {}
		const query = storageQueries(choice, lent, typed)
		const source = storageRows(await askStorage(sourceHost, {source: query.source, destPlaces: [], destDevices: []}))
		const dest = storageRows(await askStorage(destHost, {source: [], destPlaces: query.destPlaces, destDevices: query.destDevices}))
		const plan = storagePlan({choice, items: lent, destinations: typed, places: dest.places, sizes: source.sizes, devices: dest.devices, reads: source.reads})
		return {plan, grants: hostFileGrants(choice, plan.attachments, dest.home, destHost?.server === true)}
	}
	function moveStoragePlan(input, preview) {
		const choice = input?.choice
		if ((choice !== 'start' && choice !== 'copy' && choice !== 'relocate') || !preview?.lent?.length) return null
		const granted = new Set(Array.isArray(input?.grant) ? input.grant.map(String) : [])
		const grants = (Array.isArray(preview?.grants) ? preview.grants : []).map((item) => item?.id).filter((id) => id === 'host-files' && granted.has(id))
		return {
			choice,
			lent: preview.lent.map((item) => ({id: item.id, kind: item.kind, path: item.path})),
			attachments: preview.storage?.attachments ?? [],
			...(grants.length ? {grants} : {}),
		}
	}
	async function movePreview(input) {
		const appId = appMoveId(input?.appId)
		if (!appId) throw new RpcError('BAD_REQUEST', 'Unknown app')
		destinationAsked(input)
		const found = await locateApp(appId, input?.fromHostId)
		const dest = await placeOf(input?.toHostId)
		if (dest.container) throw new RpcError('PRECONDITION_FAILED', 'System containers don’t run the App Store.')
		const label = found.local?.name || found.remote?.name || appId
		const warnings = ['The app stops while it moves, then starts on the new computer.']
		let ok = true
		const refuse = (text) => {
			ok = false
			warnings.unshift(text)
		}
		if (samePlace(found.host, dest)) refuse(`${label} is already on that computer`)
		if (!dest.online) refuse('That computer is offline right now.')
		if (found.local?.system) refuse(`${label} stays on this server.`)
		const users = found.local ? await appsUsing(found.local) : []
		if (users.length) refuse(`${users.join(', ')} still need ${label} here.`)
		const staleHosts = [found.host, dest].filter((host, index, all) => host && !host.server && host.connectorCurrent === false && all.findIndex((other) => other && other.id === host.id) === index)
		let setup = null
		if (staleHosts.length) {
			const names = staleHosts.map((host) => host.name || 'that computer')
			refuse(names.length === 1 ? `Update the connector on ${names[0]}, then move again.` : `Update the connector on ${names.join(' and ')}, then move again.`)
			const host = staleHosts[0]
			setup = {hostId: host.id, name: host.name || 'that computer', kind: 'connector'}
		}
		let composeText = ''
		if (found.local && !found.local.system) composeText = await readFile(join(appDir(appId), 'compose.omarchy.yml'), 'utf8').catch(() => '')
		const needsVolumes = found.local ? composeFacts(composeText).named.length > 0 : true
		if (ok && !dest.server && dest.online && dest.connectorCurrent !== false) {
			const probed = await runtimeProbe(dest, needsVolumes)
			if (probed?.kind === 'connector') {
				setup = probed
				refuse(`Update the connector on ${probed.name}, then move again.`)
			} else if (probed?.missing?.length) {
				setup = probed
				refuse(`${probed.name} needs ${runtimeNeeds(probed.missing)} before ${label} can move there.`)
			}
		}
		if (ok && dest.server) {
			const local = await localRuntimeSetup(dest.name)
			if (local?.missing?.length && local.installable) {
				setup = {hostId: local.hostId, name: local.name, kind: 'runtime', missing: local.missing}
				refuse(`${local.name} needs ${runtimeNeeds(local.missing)} before ${label} can move there.`)
			} else if (local?.missing?.length) {
				refuse(`${local.name} needs ${runtimeNeeds(local.missing)}, and its package manager can’t install them from here.`)
			} else {
				const health = await engineHealth()
				if (!health.ok) refuse(health.message)
			}
		}
		let lent = []
		let savedLibraries = null
		if (found.local && !found.local.system) {
			const text = composeText
			const facts = composeFacts(text)
			const storage = previewStorage({
				kind: 'app',
				appDir: appDir(appId),
				home,
				binds: facts.binds,
				folders: found.local.folders,
				usb: found.local.usbDevices,
				outside: outsideBinds(facts.binds, appDir(appId)),
				expand: (src) => expandVars(src, composeEnv(found.local)),
			})
			lent = storage.lent
			if (storage.warning) warnings.push(storage.warning)
			if (found.local.oidc?.enabled) warnings.push('Sign-in with My Own Data Center is removed here when the app leaves.')
			if ((found.local.usbDevices ?? []).length && !lent.some((item) => item.kind === 'usb')) warnings.push('USB devices stay on the old computer.')
		} else if (ok && !found.local && found.host && !found.host.server && typeof callAgent === 'function') {
			let sources = null
			try {
				sources = await callAgent(found.host.id, 'app-move-sources', {appId}, 60_000)
			} catch { }
			if (sources && typeof sources === 'object' && typeof sources.compose === 'string') {
				const remoteHome = typeof sources.home === 'string' ? sources.home.replace(/\/+$/, '') : ''
				const remoteDir = typeof sources.appDir === 'string' ? sources.appDir.replace(/\/+$/, '') : ''
				const overlay = {}
				for (const [key, value] of Object.entries(sources.env ?? {})) {
					if (typeof value === 'string' && value.startsWith('/')) overlay[key] = value
				}
				savedLibraries = overlay
				const facts = composeFacts(sources.compose)
				const storage = previewStorage({
					kind: 'app',
					appDir: remoteDir,
					home: remoteHome,
					binds: facts.binds,
					outside: outsideBinds(facts.binds, remoteDir),
					expand: (src) => expandVars(src, {...(remoteHome ? userDirEnv(remoteHome) : {}), ...overlay}),
				})
				lent = storage.lent
				if (storage.warning) warnings.push(storage.warning)
			}
		}
		const elsewhere = !dest.server && (await remoteApps().catch(() => [])).some((a) => a.id === appId && a.computerId === dest.id)
		const here = dest.server && state.apps.some((a) => a.id === appId && a.state !== 'error')
		if (!samePlace(found.host, dest) && (elsewhere || here)) refuse('That app is already on that computer.')
		const moving = found.local || found.remote
		if (ok && lanIdentityWanted(moving?.lanIdentity)) {
			const sourceHost = found.host?.hostname || (found.local ? os.hostname() : '')
			const name = publishedLanName(moving, sourceHost)
			const destHost = dest.hostname || (dest.server ? os.hostname() : '')
			if (hostnameTaken(name, destHost)) refuse(LAN_NAME_TAKEN)
			else if (dest.server) {
				if (lanNameTaken(name, appId)) refuse(LAN_NAME_USED)
			} else {
				const taken = (await remoteApps().catch(() => [])).some((app) => app && app.computerId === dest.id && app.id !== appId && lanIdentityWanted(app.lanIdentity) && publishedLanName(app, destHost) === name)
				if (taken) refuse(LAN_NAME_USED)
			}
		}
		let storage = null
		let grants = []
		if (lent.length && (input?.choice === 'start' || input?.choice === 'copy' || input?.choice === 'relocate')) {
			const checked = await storageReport(found.host, dest, input.choice, lent, input?.destinations)
			storage = checked.plan
			grants = checked.grants
		}
		return {live: {ok: false, reason: 'An app stops while it moves.'}, offline: {ok, warnings}, setup, ...(lent.length ? {lent} : {}), ...(savedLibraries && Object.keys(savedLibraries).length ? {libraries: savedLibraries} : {}), ...(storage ? {storage} : {}), ...(grants.length ? {grants} : {})}
	}
	async function exportVolumes(project, logicals, dir) {
		if (!logicals.length) return
		await mkdir(dir, {recursive: true})
		let listed = []
		try {
			listed = JSON.parse(await run('podman', ['volume', 'ls', '--format', 'json'], {env: engineEnv}) || '[]')
		} catch {
			throw new RpcError('PRECONDITION_FAILED', 'This app keeps data in a Podman volume, and that volume couldn’t be read.')
		}
		if (!Array.isArray(listed)) throw new RpcError('PRECONDITION_FAILED', 'This app keeps data in a Podman volume, and that volume couldn’t be read.')
		const have = new Map(listed.map((row) => [String(row?.Name ?? ''), row]))
		for (const logical of logicals) {
			const name = [`${project}_${logical}`, logical].find((candidate) => have.has(candidate))
			if (!name) continue
			await run('podman', ['volume', 'export', name, '-o', join(dir, `${logical}.tar`)], {env: engineEnv, timeout: 60 * 60_000})
		}
	}
	async function importVolumes(project, dir) {
		const names = (await readdir(dir).catch(() => [])).filter((name) => name.endsWith('.tar'))
		for (const file of names) {
			const logical = file.slice(0, -4)
			if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,64}$/.test(logical)) throw new RpcError('BAD_REQUEST', 'That archive isn’t safe')
			const target = `${project}_${logical}`
			await run('podman', ['volume', 'create', target], {env: engineEnv}).catch(() => {})
			await run('podman', ['volume', 'import', target, join(dir, file)], {env: engineEnv, timeout: 60 * 60_000})
		}
	}
	async function packLocal(app, plan) {
		await mkdir(movesDir, {recursive: true, mode: 0o700})
		const stage = await mkdtemp(join(movesDir, 'pack-'))
		const file = join(movesDir, `${app.id}--${Date.now()}.tar.gz`)
		try {
			const text = await readFile(join(appDir(app.id), 'compose.omarchy.yml'), 'utf8').catch(() => '')
			const facts = composeFacts(text)
			await exportVolumes(project(app.id), facts.named, join(stage, 'volumes'))
			await mkdir(join(stage, 'volumes'), {recursive: true})
			const record = {...app, appDir: appDir(app.id), ...(lanIdentityWanted(app.lanIdentity) ? {lanName: publishedLanName(app)} : {})}
			if (plan?.choice) {
				if (plan.choice === 'start') plan.variables = [...new Set(lentEnvNames(composeEnv(app), plan.lent))]
				const applied = applyMovedApp({
					folders: app.folders,
					libraries: app.libraries,
					folderIds: app.folderIds,
					envText: '',
					composeText: '',
					oldDir: appDir(app.id),
					newDir: appDir(app.id),
					moveStorage: plan,
				})
				record.folders = applied.folders
				record.libraries = applied.libraries
				record.folderIds = applied.folderIds
				record.moveStorage = plan
			}
			if (Array.isArray(plan?.grants) && plan.grants.includes('host-files')) {
				record.permissions = [...new Set([...(Array.isArray(record.permissions) ? record.permissions : []), 'host-files'])]
			}
			await writeFile(join(stage, 'record.json'), JSON.stringify(record))
			await writeFile(join(stage, 'env.json'), JSON.stringify(envForArchive(text, composeEnv(app), appDir(app.id))))
			await packOwnedArchive({
				file,
				appDirParent: installedDir,
				appId: app.id,
				stage,
				onDenied: async () => {
					await rm(file, {force: true}).catch(() => {})
					const recordPath = join(stage, 'record.json')
					const record = JSON.parse(await readFile(recordPath, 'utf8'))
					record.archiveOwners = 'podman-namespace'
					await writeFile(recordPath, JSON.stringify(record))
				},
				unshare: async (cmd, args) => {
					const stdout = await run('podman', ['unshare', cmd, ...args], {env: engineEnv, timeout: 60 * 60_000})
					return {stdout: stdout ?? ''}
				},
			})
			return file
		} catch (error) {
			await rm(file, {force: true}).catch(() => {})
			throw error
		} finally {
			await rm(stage, {recursive: true, force: true}).catch(() => {})
		}
	}
	async function pullRemote(host, appId, onBytes) {
		if (typeof callAgent !== 'function') throw new RpcError('PRECONDITION_FAILED', 'That computer can’t move an app yet.')
		await mkdir(movesDir, {recursive: true, mode: 0o700})
		const began = await callAgent(host.id, 'app-export-begin', {appId}, 60 * 60_000)
		const file = join(movesDir, `${appId}--${Date.now()}.tar.gz`)
		await writeFile(file, '')
		try {
			await relayFile({
				size: began.size,
				read: (offset, length) => callAgent(host.id, 'app-export-chunk', {file: began.file, offset, length}, 60_000),
				write: (offset, data) => writeChunk(file, offset, data),
				onBytes,
			})
			return {file, remoteFile: began.file}
		} catch (error) {
			await rm(file, {force: true}).catch(() => {})
			await callAgent(host.id, 'app-export-abort', {file: began.file, appId}, 120_000).catch(() => {})
			throw error
		}
	}
	async function adoptLocal(appId, file, fallback, plan) {
		const stage = await mkdtemp(join(movesDir, 'in-'))
		const namespaced = (await archiveOwnerMode(file)) === 'podman-namespace'
		let claimedLan = ''
		try {
			await unpackArchive({
				file,
				destParent: stage,
				appId,
				...(namespaced ? {run: async (cmd, args, opts) => {
					if (args?.[0] === '-xzf') {
						await run('podman', ['unshare', 'tar', '--numeric-owner', ...args], {env: engineEnv, timeout: 60 * 60_000})
						return {stdout: ''}
					}
					return {stdout: await execP(cmd, args, opts)}
				}} : {}),
			})
			const dir = appDir(appId)
			const record = JSON.parse(await readFile(join(stage, 'record.json'), 'utf8').catch(() => '{}'))
			const stagedLan = await lanMetaFromMove(record, join(stage, appId))
			const stagedCompose = stagedLan ? await readFile(join(stage, appId, 'compose.yml'), 'utf8').catch(() => '') : ''
			const stagedHost = stagedLan ? String(stagedLan.lanName || composeLanHostname({lanWeb: stagedLan.lanWeb || stagedLan.web || record.lanWeb}, stagedCompose) || '') : ''
			if (stagedLan) claimedLan = await claimChosenLanName(appId, stagedHost, appId)
			await rm(dir, {recursive: true, force: true}).catch(() => {})
			if (namespaced) await run('podman', ['unshare', 'cp', '-a', join(stage, appId), dir], {env: engineEnv, timeout: 60 * 60_000})
			else await cp(join(stage, appId), dir, {recursive: true})
			const composePath = join(dir, 'compose.omarchy.yml')
			if (!(await exists(composePath))) await copyFile(join(dir, 'compose.yml'), composePath)
			const text = await readFile(composePath, 'utf8')
			const oldDir = typeof record.appDir === 'string' ? record.appDir.replace(/\/+$/, '') : ''
			const storedPlan = plan?.choice ? plan : record.moveStorage
			const envText = await readFile(join(dir, '.env'), 'utf8').catch(() => '')
			const applied = storedPlan?.choice ? applyMovedApp({
				folders: record.folders,
				libraries: record.libraries,
				folderIds: record.folderIds,
				envText,
				composeText: text,
				oldDir,
				newDir: dir,
				moveStorage: storedPlan,
			}) : null
			if (applied) {
				await writeFile(join(dir, '.env'), applied.envText)
				if (await exists(composePath)) await writeFile(composePath, applied.composeText)
			}
			const folders = {}
			const folderSource = applied ? applied.folders : (record.folders ?? {})
			for (const [key, value] of Object.entries(folderSource)) {
				if (typeof value !== 'string') continue
				folders[key] = !applied && oldDir && (value === oldDir || value.startsWith(`${oldDir}/`)) ? `${dir}${value.slice(oldDir.length)}` : value
			}
			const listed = await webFromListing(dir)
			const permissions = Array.isArray(record.permissions) ? [...record.permissions] : []
			if (Array.isArray(storedPlan?.grants) && storedPlan.grants.includes('host-files') && !permissions.includes('host-files')) permissions.push('host-files')
			const loop = loopbackPort(text) || 0
			const hostNet = hostNetwork(text)
			const port = positivePort(record.port) || listed?.port || loop
			let internalPort = positivePort(record.internalPort)
			if (hostNet) internalPort = 0
			else if (!internalPort && loop && (loop !== port || (!listed?.port && !positivePort(record.port)))) internalPort = loop
			const lan = await lanMetaFromMove(record, dir)
			const keptLan = lan ? String(lan.lanName || composeLanHostname({lanWeb: lan.lanWeb || lan.web || record.lanWeb}, text) || '') : ''
			if (lan) {
				assertChosenLanName(appId, keptLan, appId)
				lan.lanName = chosenAppLanName(appId, keptLan)
			}
			const app = {
				id: appId,
				name: record.name || fallback?.name || appId,
				version: record.version || fallback?.version || '',
				icon: record.icon || fallback?.icon || '',
				state: 'stopped',
				...(port ? {port, ...(internalPort ? {internalPort} : {})} : {}),
				...(record.path || listed?.path ? {path: record.path || listed?.path} : {}),
				...(record.requiresHttps || listed?.requiresHttps ? {requiresHttps: true} : {}),
				...(record.internalHttps || listed?.internalHttps ? {internalHttps: true} : {}),
				...(record.store ? {store: record.store} : {}),
				...(record.defaultUsername ? {defaultUsername: record.defaultUsername} : {}),
				...(record.defaultPassword ? {defaultPassword: record.defaultPassword} : {}),
				...(record.deterministicPassword ? {deterministicPassword: true} : {}),
				...(permissions.length ? {permissions} : {}),
				...(Array.isArray(record.needs) ? {needs: record.needs} : {}),
				...(Array.isArray(record.implements) ? {implements: record.implements} : {}),
				...(Array.isArray(record.openPorts) ? {openPorts: record.openPorts} : {}),
				...(record.viewPort ? {viewPort: record.viewPort} : {}),
				...(record.requiresHttps ? {requiresHttps: true} : {}),
				...(record.exports ? {exports: record.exports} : {}),
				...(Object.keys(folders).length ? {folders, folderIds: applied?.folderIds ?? record.folderIds} : {}),
				...(applied && Object.keys(applied.libraries).length ? {libraries: applied.libraries} : {}),
				...(lan ? {lanIdentity: true, lanMacvlan: lan.lanMacvlan || macvlanName(appId), lanName: lan.lanName || chosenAppLanName(appId, keptLan), ...(lan.lanWeb || lan.web ? {lanWeb: lan.lanWeb || lan.web} : {})} : {}),
			}
			await importVolumes(project(appId), join(stage, 'volumes'))
			state.apps = state.apps.filter((a) => a.id !== appId)
			state.apps.push(app)
			await save()
			releaseLanName(appId, claimedLan)
			claimedLan = ''
			try {
				await protectInstalledAppLan(app)
				if (lanIdentityWanted(app.lanIdentity)) await ensureAppMacvlan(app)
				await compose(app, 'up', '-d')
				if ((await liveState(app)) !== 'running') throw new Error(`${app.name || appId} started, then stopped`)
				if (lanIdentityWanted(app.lanIdentity)) await attachAppMacvlan(app)
				markStarted(app.id)
				if (app.port) await openGateways(app).catch((error) => console.error('[omarchyd] gateway', app.id, error.message))
			} catch (error) {
				state.apps = state.apps.filter((a) => a.id !== appId)
				await save().catch(() => {})
				await dropAppMacvlan(app)
				await removeAppDir(appId)
				throw error
			}
			return app
		} catch (error) {
			if (!state.apps.some((a) => a.id === appId && a.state !== 'error')) await removeAppDir(appId).catch(() => {})
			throw error
		} finally {
			releaseLanName(appId, claimedLan)
			if (namespaced) await run('podman', ['unshare', 'rm', '-rf', stage], {env: engineEnv, timeout: 120_000}).catch(() => {})
			await rm(stage, {recursive: true, force: true}).catch(() => {})
		}
	}
	async function pushRemote(host, appId, file, meta, onBytes, moveStorage) {
		if (typeof callAgent !== 'function') throw new RpcError('PRECONDITION_FAILED', 'That computer can’t move an app yet.')
		const size = (await stat(file)).size
		const began = await callAgent(host.id, 'app-import-begin', {appId}, 60_000)
		try {
			await relayFile({
				size,
				read: (offset, length) => readChunk(file, offset, length),
				write: (offset, data) => callAgent(host.id, 'app-import-chunk', {file: began.file, offset, data}, 60_000),
				onBytes,
			})
			await callAgent(host.id, 'app-import-finish', {appId, file: began.file, ...(moveStorage ? {moveStorage} : {})}, 60 * 60_000)
		} catch (error) {
			await callAgent(host.id, 'app-remove', {appId}, 120_000).catch(() => {})
			throw error
		}
		await rememberRemoteApp(host.id, {id: appId, name: meta.name || appId, version: meta.version || '', icon: meta.icon || '', port: meta.port, internalPort: meta.internalPort, path: meta.path || '', ...(lanIdentityWanted(meta.lanIdentity) ? {lanIdentity: true, ...(meta.lanName ? {lanName: meta.lanName} : {})} : {})})
	}
	async function dropLocal(app) {
		await afterUninstalls(async () => {
			closeGateway(app.id)
			if (app.port) await firewall?.close(app.port)
			if (app.viewPort) await firewall?.close(app.viewPort)
			for (const p of app.openPorts ?? []) await firewall?.close(p)
			if (await exists(join(appDir(app.id), 'compose.omarchy.yml'))) await compose(app, 'down', '--volumes', '--remove-orphans')
			await dropAppMacvlan(app)
			await removeAppDir(app.id)
			oidcRuntimeVars.delete(app.id)
			await oidc?.removeAppClient(app.id).catch(() => {})
			state.apps = state.apps.filter((a) => a.id !== app.id)
			state.recent = state.recent.filter((r) => r !== app.id)
			await save()
			await usbReleased?.(app.usbDevices ?? [])
			await stopTorIfIdle(app.id)
		})
	}
	async function folderArchivePath() {
		await mkdir(movesDir, {recursive: true, mode: 0o700})
		const base = Date.now()
		for (let bump = 0; bump < 1000; bump++) {
			const file = join(movesDir, `folder--${base + bump}.tar.gz`)
			if (!(await exists(file))) return file
		}
		throw new RpcError('PRECONDITION_FAILED', 'That folder can’t be copied right now.')
	}
	function folderCopyName(name) {
		const text = String(name ?? '').trim()
		if (!text || text === '.' || text === './' || text.startsWith('/') || text.startsWith('\\') || text.split('/').includes('..')) return ''
		return text
	}
	async function clearFolderCopies(destHost, copied) {
		for (const item of copied ?? []) {
			const files = (item?.files ?? []).map(folderCopyName).filter(Boolean)
			if (!files.length || typeof item?.path !== 'string') continue
			if (destHost?.server) {
				const root = String(item.path).replace(/\/+$/, '')
				for (const rel of files.sort((a, b) => b.length - a.length)) {
					const full = join(root, rel)
					if (full === root || !full.startsWith(`${root}/`)) continue
					const info = await lstat(full).catch(() => null)
					if (!info) continue
					if (info.isDirectory()) await rmdir(full).catch(() => {})
					else await rm(full, {force: true}).catch(() => {})
				}
				continue
			}
			if (destHost?.id && typeof callAgent === 'function') await callAgent(destHost.id, 'app-folder-clear', {path: item.path, files}, 60_000).catch(() => {})
		}
	}
	async function deliverFolders(sourceHost, destHost, plan, onBytes, copied) {
		if (plan?.choice !== 'copy') return
		for (const attachment of plan.attachments ?? []) {
			const destPath = typeof attachment?.path === 'string' ? attachment.path.replace(/\/+$/, '') : ''
			if (!destPath.startsWith('/')) continue
			const lent = (plan.lent ?? []).find((item) => item.id === attachment.id && item.kind === 'folder')
			const srcPath = typeof lent?.path === 'string' ? lent.path.replace(/\/+$/, '') : ''
			if (!srcPath.startsWith('/')) continue
			if (sourceHost?.server && destHost?.server) {
				await copyFolderInto(srcPath, destPath)
				continue
			}
			let archive = null
			let remoteFile = null
			try {
				let size
				let read
				if (sourceHost?.server) {
					archive = await folderArchivePath()
					await packFolderArchive(srcPath, archive)
					size = (await stat(archive)).size
					read = (offset, length) => readChunk(archive, offset, length)
				} else {
					if (typeof callAgent !== 'function' || !sourceHost?.id) throw new RpcError('PRECONDITION_FAILED', 'That computer can’t copy a folder yet.')
					const packed = await callAgent(sourceHost.id, 'app-folder-pack', {path: srcPath}, 60 * 60_000)
					remoteFile = packed?.file
					size = Number(packed?.size)
					read = (offset, length) => callAgent(sourceHost.id, 'app-export-chunk', {file: remoteFile, offset, length}, 60_000)
				}
				let files = []
				let remembered = false
				const remember = () => {
					if (remembered || !Array.isArray(copied) || !files.length) return
					copied.push({path: destPath, files: [...files]})
					remembered = true
				}
				if (destHost?.server) {
					if (!archive) {
						archive = await folderArchivePath()
						await relayFile({size, read, write: (offset, data) => writeChunk(archive, offset, data), onBytes})
					}
					files = (await archiveMembers(archive)).map(folderCopyName).filter(Boolean)
					remember()
					await unpackFolderArchive(archive, destPath)
				} else {
					if (typeof callAgent !== 'function' || !destHost?.id) throw new RpcError('PRECONDITION_FAILED', 'That computer can’t copy a folder yet.')
					const began = await callAgent(destHost.id, 'app-folder-begin', {path: destPath}, 60_000)
					await relayFile({
						size,
						read,
						write: (offset, data) => callAgent(destHost.id, 'app-import-chunk', {file: began.file, offset, data}, 60_000),
						onBytes,
					})
					if (archive) files = (await archiveMembers(archive)).map(folderCopyName).filter(Boolean)
					remember()
					let unpacked = await callAgent(destHost.id, 'app-folder-unpack', {file: began.file, path: destPath}, 60 * 60_000)
					if (typeof unpacked === 'string') {
						try {
							unpacked = JSON.parse(unpacked)
						} catch {
							unpacked = {}
						}
					}
					if (!files.length) {
						files = (Array.isArray(unpacked?.files) ? unpacked.files : []).map(folderCopyName).filter(Boolean)
						remember()
					}
				}
			} finally {
				if (archive) await rm(archive, {force: true}).catch(() => {})
				if (remoteFile && sourceHost?.id && typeof callAgent === 'function') await callAgent(sourceHost.id, 'app-export-delete', {file: remoteFile}, 30_000).catch(() => {})
			}
		}
	}
	async function move(input, ctx) {
		const appId = appMoveId(input?.appId)
		if (!appId) throw new RpcError('BAD_REQUEST', 'Unknown app')
		destinationAsked(input)
		const found = await locateApp(appId, input?.fromHostId)
		const dest = await placeOf(input?.toHostId)
		const preview = await movePreview(input)
		if (!preview.offline.ok) throw new RpcError('PRECONDITION_FAILED', preview.offline.warnings[0] || 'That app can’t move there')
		const plan = moveStoragePlan(input, preview)
		if (plan && preview.storage?.ready !== true) {
			const reason = (preview.storage?.rows ?? []).find((row) => row.reason)?.reason
			throw new RpcError('PRECONDITION_FAILED', reason || 'The new computer isn’t ready for that yet.')
		}
		if ((preview.grants ?? []).some((item) => item?.id === 'host-files') && !(Array.isArray(input?.grant) && input.grant.map(String).includes('host-files'))) {
			throw new RpcError('PRECONDITION_FAILED', 'Moving needs your permission: read and change folders on the server.')
		}
		if (movingApps.has(appId)) throw new RpcError('CONFLICT', 'That app is already moving')
		if (found.local && busy.has(appId)) throw new RpcError('CONFLICT', `${found.local.name} is busy`)
		movingApps.add(appId)
		if (found.local) busy.set(appId, {state: 'moving'})
		const label = found.local?.name || found.remote?.name || appId
		let jobId = null
		let archive = null
		let remoteArchive = null
		let stopped = false
		let imported = false
		const copied = []
		const note = async (done, total, step) => {
			if (!jobId || !transferJobs?.progress) return
			await transferJobs.progress(ctx?.auth, jobId, done, total, step).catch(() => {})
		}
		try {
			if (transferJobs?.begin && ctx?.auth) {
				const started = await transferJobs.begin(ctx.auth, label).catch(() => null)
				jobId = started?.id ?? null
			}
			await note(0, 0, 'Stopping')
			if (found.local && !found.local.system) {
				await compose(found.local, 'stop').catch(() => {})
				if (lanIdentityWanted(found.local.lanIdentity)) await dropAppMacvlan(found.local)
			}
			stopped = true
			await note(0, 0, 'Packing')
			const onBytes = (done, total) => note(done, total, 'Copying')
			if (found.local) archive = await packLocal(found.local, plan)
			else {
				const pulled = await pullRemote(found.host, appId, onBytes)
				archive = pulled.file
				remoteArchive = pulled.remoteFile
			}
			await note(0, 0, 'Copying')
			await deliverFolders(found.host, dest, plan, onBytes, copied)
			if (dest.server) await adoptLocal(appId, archive, found.remote, plan)
			else await pushRemote(dest, appId, archive, {name: label, version: found.local?.version || found.remote?.version || '', icon: found.local?.icon || found.remote?.icon || '', port: found.local?.port || found.remote?.port, internalPort: found.local?.internalPort || found.remote?.internalPort, path: found.local?.path || found.remote?.path || '', lanIdentity: found.local?.lanIdentity === true || found.remote?.lanIdentity === true, lanName: publishedLanName(found.local || found.remote, found.host?.hostname || (found.local ? os.hostname() : ''))}, onBytes, plan)
			imported = true
			await note(0, 0, 'Removing the old copy')
			if (found.local) await dropLocal(found.local)
			else {
				await callAgent(found.host.id, 'app-remove', {appId}, 120_000)
				await forgetRemoteApp(found.host.id, appId)
			}
			if (jobId && transferJobs?.finish) await transferJobs.finish(ctx.auth, jobId, true).catch(() => {})
			return {jobId}
		} catch (error) {
			if (!imported) await clearFolderCopies(dest, copied)
			if (stopped && !imported && found.local) {
				await compose(found.local, 'up', '-d').catch(() => {})
				if (lanIdentityWanted(found.local.lanIdentity)) {
					await ensureAppMacvlan(found.local).catch(() => {})
					await attachAppMacvlan(found.local).catch(() => {})
				}
			}
			if (stopped && !imported && !found.local && remoteArchive) await callAgent(found.host.id, 'app-export-abort', {file: remoteArchive, appId}, 120_000).catch(() => {})
			if (jobId && transferJobs?.finish) await transferJobs.finish(ctx.auth, jobId, false, error instanceof Error ? error.message : String(error)).catch(() => {})
			if (error instanceof RpcError && /Unknown action|doesn’t allow managing|doesn't allow managing/.test(error.message)) {
				const named = [dest, found.host].find((host) => host && !host.server)
				throw new RpcError('PRECONDITION_FAILED', `Update the connector on ${named?.name || 'that computer'}, then move again.`)
			}
			if (error instanceof RpcError) throw error
			const detailText = String(error?.message ?? error).replace(/\s+/g, ' ').trim()
			const detail = detailText.length > 300 ? detailText.slice(-300) : detailText
			throw new RpcError('BAD_GATEWAY', detail || `${label} couldn’t move`)
		} finally {
			movingApps.delete(appId)
			if (found.local) busy.delete(appId)
			if (archive) await rm(archive, {force: true}).catch(() => {})
			if (remoteArchive && typeof callAgent === 'function') await callAgent(found.host.id, 'app-export-delete', {file: remoteArchive}, 30_000).catch(() => {})
		}
	}

	function attachmentMatches(record, expected) {
		if (!expected || typeof expected !== 'object') return true
		for (const group of ['libraries', 'folders']) {
			const want = expected[group]
			if (!want || typeof want !== 'object' || Array.isArray(want)) continue
			const have = record?.[group] && typeof record[group] === 'object' && !Array.isArray(record[group]) ? record[group] : {}
			for (const [key, value] of Object.entries(want)) if (have[key] !== value) return false
		}
		return true
	}
	function remotePathsMatch(sources, expected) {
		const env = sources?.env && typeof sources.env === 'object' && !Array.isArray(sources.env) ? sources.env : {}
		const want = expected?.libraries
		const pairs = want && typeof want === 'object' && !Array.isArray(want) ? Object.entries(want) : []
		if (!pairs.length) return !Object.values(env).some((value) => typeof value === 'string' && value.startsWith('/'))
		for (const [key, value] of pairs) if (env[key] !== value) return false
		return true
	}
	async function restoreRemote(found, expected) {
		if (typeof callAgent !== 'function' || !found.host?.id || !found.remote) return {ok: false}
		try {
			const started = await callAgent(found.host.id, 'app-control', {appId: found.remote.id, verb: 'start'}, 180_000)
			if (started?.state !== 'running') return {ok: false}
			const sources = await callAgent(found.host.id, 'app-move-sources', {appId: found.remote.id}, 60_000)
			return {ok: remotePathsMatch(sources, expected)}
		} catch {
			return {ok: false}
		}
	}
	async function moveCancel(input) {
		const appId = appMoveId(input?.appId)
		if (!appId) throw new RpcError('BAD_REQUEST', 'Unknown app')
		const found = await locateApp(appId, input?.fromHostId)
		if (!found.local) return restoreRemote(found, input?.expected)
		if (found.local.system) return {ok: false}
		try {
			await compose(found.local, 'up', '-d')
			if (lanIdentityWanted(found.local.lanIdentity)) {
				await ensureAppMacvlan(found.local)
				await attachAppMacvlan(found.local)
			}
		} catch {
			return {ok: false}
		}
		const running = (await liveState(found.local)) === 'running'
		const shown = {
			libraries: resolvedLibraries(home, appDir(found.local.id), found.local.libraries),
			folders: found.local.folders,
		}
		return {ok: running && attachmentMatches(shown, input?.expected)}
	}

	async function uninstall(input) {
		await ready
		const id = String(input?.appId ?? '')
		const local = state.apps.find((app) => app.id === id)
		if (!local) {
			const remote = await remoteOf(id)
			if (busy.has(remote.id)) throw new RpcError('CONFLICT', `${remote.name} is busy`)
			busy.set(remote.id, {state: 'uninstalling'})
			try {
				const host = await placeOf(remote.computerId)
				if (!host?.online) throw new RpcError('PRECONDITION_FAILED', `${host?.name || 'That computer'} is offline.`)
				if (typeof callAgent !== 'function') throw new RpcError('PRECONDITION_FAILED', 'That computer can’t remove this app yet.')
				try {
					await callAgent(host.id, 'app-remove', {appId: remote.id}, 180_000)
				} catch (error) {
					if (/unknown action/i.test(String(error?.message ?? ''))) throw new RpcError('PRECONDITION_FAILED', `Update the connector on ${host.name}, then try again.`)
					throw error
				}
				closeRemoteGateway(remote.id)
				const view = remoteViews.get(remote.id)
				view?.relay?.close?.()
				if (view?.viewPort) await firewall?.close(view.viewPort).catch(() => {})
				remoteViews.delete(remote.id)
				await forgetRemoteApp(remote.computerId, remote.id)
			} finally {
				busy.delete(remote.id)
			}
			return true
		}
		const app = local
		if (busy.has(app.id)) throw new RpcError('CONFLICT', `${app.name} is busy`)
		busy.set(app.id, {state: 'uninstalling'})
		try {
		const provides = [app.id, ...(app.implements ?? [])]
		const users = []
		for (const other of state.apps) {
			if (other.id === app.id) continue
			const otherNeeds = Array.isArray(other.needs) ? other.needs : ((await findInRegistry(other.id).catch(() => null))?.needs ?? [])
			const needs = otherNeeds.filter((n) => provides.includes(n))
			if (needs.some((n) => !state.apps.some((a) => a.id !== app.id && a.state !== 'error' && (a.id === n || (a.implements ?? []).includes(n))))) users.push(other.name ?? other.id)
		}
		if (users.length) throw new RpcError('PRECONDITION_FAILED', `${users.join(', ')} ${users.length > 1 ? 'need' : 'needs'} ${app.name ?? app.id}. Uninstall ${users.length > 1 ? 'them' : 'it'} first.`)
			await afterUninstalls(async () => {
				closeGateway(app.id)
				if (app.port) await firewall?.close(app.port)
				if (app.viewPort) await firewall?.close(app.viewPort)
				for (const p of app.openPorts ?? []) await firewall?.close(p)
				try {
					if (app.system) await systemApps?.uninstall(app)
					if (await exists(join(appDir(app.id), 'compose.omarchy.yml'))) await compose(app, 'down', '--volumes', '--remove-orphans')
				} catch (error) {
					if (error instanceof RpcError) throw error
					console.error(`[omarchyd] uninstalling ${app.id}:`, error)
					const detail = String(error.message ?? error).replace(/\s+/g, ' ').trim().slice(-300)
					throw new RpcError('BAD_GATEWAY', `Couldn’t uninstall ${app.name ?? app.id}: ${detail}`)
				}
				await removeAppDir(app.id)
				await dropAppMacvlan(app)
				oidcRuntimeVars.delete(app.id)
				await oidc?.removeAppClient(app.id).catch(() => {})
				state.apps = state.apps.filter((a) => a.id !== app.id)
				state.recent = state.recent.filter((r) => r !== app.id)
				await save()
				await usbReleased?.(app.usbDevices ?? [])
				await stopTorIfIdle(app.id)
			})
		} finally {
			busy.delete(app.id)
		}
		return true
	}

	async function updates() {
		const stores = await registry()
		const byId = new Map(stores.flatMap((s) => s.apps.map((a) => [a.id, a])))
		const out = []
		for (const a of state.apps) {
			if (a.system) continue
			let src = null
			if (a.store) {
				const st = stores.find((x) => x.url.toLowerCase() === a.store.toLowerCase())
				src = st?.apps.find((x) => x.id === a.id) ?? null
			} else {
				for (const st of stores) {
					const hit = st.apps.find((x) => x.id === a.id && !x.web)
					if (hit) {
						src = hit
						break
					}
				}
				src ??= byId.get(a.id)
			}
			if (src?.version && a.version && src.version !== a.version) out.push({id: a.id, version: src.version})
		}
		return out
	}

	async function shellFor(appId) {
		await ready
		const app = findInstalled(String(appId))
		if (app.system) throw new RpcError('PRECONDITION_FAILED', `${app.name} runs on the server itself, not in a container. Use the Terminal.`)
		const doc = YAML.parse(await readFile(join(appDir(app.id), 'compose.omarchy.yml'), 'utf8')) ?? {}
		const names = Object.keys(doc.services ?? {})
		const main = names.find((n) => (doc.services[n].ports ?? []).some((p) => String(p).startsWith(`127.0.0.1:${app.internalPort}:`))) ?? names[0]
		if (!main) throw new RpcError('NOT_FOUND', 'That app has no containers')
		return {
			command: ['docker-compose', '-p', project(app.id), '-f', join(appDir(app.id), 'compose.omarchy.yml'), 'exec', main, 'sh', '-c', 'command -v bash >/dev/null 2>&1 && exec bash || exec sh'],
			env: {...process.env, ...composeEnv(app)},
			cwd: appDir(app.id),
		}
	}

	let appUsage = {at: 0, list: [], running: null}
	const parseSize = (t) => {
		const m = /([\d.]+)\s*([kKMGT]?i?B)/.exec(String(t ?? ''))
		if (!m) return 0
		const unit = m[2].toUpperCase().replace('I', '')
		const base = /I/i.test(m[2].slice(1, 2)) ? 1024 : 1000
		return Number(m[1]) * base ** ({B: 0, KB: 1, MB: 2, GB: 3, TB: 4}[unit] ?? 0)
	}
	async function measureApps() {
		const ps = JSON.parse((await run('podman', ['ps', '--format', 'json'], {env: engineEnv, timeout: 15_000}).catch(() => '[]')) || '[]')
		const appOf = new Map()
		for (const c of ps) {
			const proj = c.Labels?.['com.docker.compose.project'] ?? ''
			const id = proj.startsWith('omarchy-') ? proj.slice(8) : null
			if (id && state.apps.some((a) => a.id === id)) appOf.set(c.Id, id)
		}
		if (!appOf.size) return (appUsage = {at: Date.now(), list: [], running: null})
		const stats = JSON.parse((await run('podman', ['stats', '--no-stream', '--format', 'json'], {env: engineEnv, timeout: 30_000}).catch(() => '[]')) || '[]')
		const by = new Map()
		for (const s of stats) {
			const full = [...appOf.keys()].find((k) => k.startsWith(s.id ?? s.ID ?? '')) ?? null
			const id = full && appOf.get(full)
			if (!id) continue
			const cur = by.get(id) ?? {cpuShare: 0, memBytes: 0}
			cur.cpuShare += (parseFloat(s.cpu_percent ?? s.CPUPerc ?? '0') || 0) / 100
			cur.memBytes += parseSize(String(s.mem_usage ?? s.MemUsage ?? '').split('/')[0])
			by.set(id, cur)
		}
		appUsage = {at: Date.now(), list: [...by].map(([id, u]) => ({id, ...u})), running: null}
	}
	function usage() {
		return appUsage.list
	}
	function refreshUsage() {
		if (!appUsage.running) appUsage.running = measureApps().catch(() => (appUsage.running = null))
	}

	async function mcpTargets() {
		await ready
		const live = await liveStates()
		const out = []
		for (const a of state.apps) {
			if (!a.mcp || !a.mcpInternalPort) continue
			const b = busy.get(a.id)
			const shown = b?.state ?? (a.state === 'error' ? 'unknown' : (live.get(a.id) ?? 'unknown'))
			if (shown !== 'running' && shown !== 'ready') continue
			const path = typeof a.mcp.path === 'string' && a.mcp.path.startsWith('/') ? a.mcp.path : `/${a.mcp.path ?? ''}`
			out.push({appId: a.id, name: a.name, url: `http://127.0.0.1:${a.mcpInternalPort}${path}`, transport: a.mcp.transport, running: true})
		}
		return out
	}

	const assertOwner = (auth) => {
		if (auth?.userId !== 'owner') throw new RpcError('FORBIDDEN', 'Only the server’s owner can publish apps')
	}
	function authenticatePublish(req) {
		const path = String(req?.url ?? '').split('?')[0]
		if (!PUBLISH_RPC.has(path)) return null
		const bearer = /^Bearer (\S+)$/.exec(req?.headers?.authorization ?? '')?.[1]
		if (!bearer || !publishToken) return null
		const got = Buffer.from(bearer)
		const want = Buffer.from(publishToken)
		if (got.length !== want.length || !timingSafeEqual(got, want)) return null
		return {userId: 'owner', kind: 'publish'}
	}
	async function assertBinary(binary) {
		const real = await realpath(String(binary ?? '')).catch(() => '')
		if (!real) throw new RpcError('BAD_REQUEST', 'That binary isn’t there')
		const homeReal = await realpath(home).catch(() => home)
		const underHome = real === homeReal || real.startsWith(`${homeReal}/`)
		const hidden = real.slice(homeReal.length).split('/').some((part) => part.startsWith('.'))
		if (!underHome || hidden || refusedMount(real, homeReal)) throw new RpcError('BAD_REQUEST', 'The binary has to be a file inside your home folder')
		const st = await stat(real)
		if (!st.isFile()) throw new RpcError('BAD_REQUEST', 'The binary has to be a file inside your home folder')
		if (st.size > 512 * 1024 * 1024) throw new RpcError('BAD_REQUEST', 'That binary is larger than 512 MB')
		return real
	}
	async function assertAssets(dir) {
		const real = await realpath(String(dir ?? '')).catch(() => '')
		if (!real) throw new RpcError('BAD_REQUEST', 'Those files aren’t there')
		const homeReal = await realpath(home).catch(() => home)
		const hidden = real.slice(homeReal.length).split('/').some((part) => part.startsWith('.'))
		if (!(real === homeReal || real.startsWith(`${homeReal}/`)) || hidden || refusedMount(real, homeReal)) throw new RpcError('BAD_REQUEST', 'Those files have to be inside your home folder')
		if (!(await stat(real)).isDirectory()) throw new RpcError('BAD_REQUEST', 'Those files have to be a folder')
		const pending = [real]
		let size = 0
		while (pending.length) {
			const dir = pending.pop()
			for (const name of await readdir(dir)) {
				if (name.startsWith('.')) throw new RpcError('BAD_REQUEST', 'Those files can’t include a hidden folder')
				const path = join(dir, name)
				const st = await lstat(path)
				if (st.isSymbolicLink()) throw new RpcError('BAD_REQUEST', 'Those files can’t include a link')
				if (st.isDirectory()) pending.push(path)
				else if (st.isFile()) {
					size += st.size
					if (size > 64 * 1024 * 1024) throw new RpcError('BAD_REQUEST', 'Those files are larger than 64 MB')
				} else throw new RpcError('BAD_REQUEST', 'Those files have to be ordinary files')
			}
		}
		return real
	}
	async function buildRuntimeImage(id, version, binary, ports, assets) {
		const tag = `localhost/omarchy-published/${id}:${version}`
		const context = await mkdtemp(join(os.tmpdir(), 'omarchy-publish-'))
		try {
			await cp(binary, join(context, 'app'))
			await chmod(join(context, 'app'), 0o755)
			await cp(API_PROXY, join(context, 'api-proxy'))
			await chmod(join(context, 'api-proxy'), 0o755)
			await cp(BIND_SHIM, join(context, 'bind-localhost.c'))
			await cp(OMARCHY_SETUP, join(context, 'omarchy-setup.sh'))
			if (assets) await cp(assets, join(context, 'static'), {recursive: true})
			await writeFile(join(context, 'Containerfile'), runtimeContainerfile({...ports, assets: !!assets}))
			await run('podman', ['build', '-f', join(context, 'Containerfile'), '-t', tag, context], {env: engineEnv, timeout: 30 * 60_000})
		} finally {
			await rm(context, {recursive: true, force: true})
		}
		return tag
	}
	async function waitInstalled(id) {
		const end = Date.now() + 60_000
		for (;;) {
			const app = state.apps.find((a) => a.id === id)
			if (app && app.state !== 'installing' && !busy.has(id)) {
				if (app.state === 'error') throw new RpcError('BAD_GATEWAY', app.error || 'It didn’t install')
				return app
			}
			if (Date.now() > end) throw new RpcError('BAD_GATEWAY', 'Installing took too long')
			await new Promise((r) => setTimeout(r, 15))
		}
	}
	async function publish(input, ctx) {
		await ready
		assertOwner(ctx?.auth)
		const id = String(input?.appId ?? '')
		if (!APP_ID.test(id)) throw new RpcError('BAD_REQUEST', 'Use a short lowercase id, such as field-service')
		const name = String(input?.name ?? '').trim().slice(0, 80)
		if (!name) throw new RpcError('BAD_REQUEST', 'Give the app a name')
		const installed = state.apps.find((a) => a.id === id)
		if (installed && installed.store !== PUBLISHED_STORE) throw new RpcError('CONFLICT', `${installed.name} is already installed from another store`)
		let previousWeb = null
		if (installed) {
			try {
				const prev = YAML.parse(await readFile(join(storeDir(PUBLISHED_STORE), id, 'omarchy-app.yml'), 'utf8'))
				const n = Number(prev?.web?.port)
				if (Number.isInteger(n) && n >= 1 && n <= 65535) previousWeb = n
			} catch { }
		}
		const containerPort = input?.containerPort === undefined ? (previousWeb ?? 7860) : Number(input.containerPort)
		if (!Number.isInteger(containerPort) || containerPort < 1 || containerPort > 65535) throw new RpcError('BAD_REQUEST', 'The app’s own port has to be from 1 to 65535')
		if (installed && previousWeb !== null && containerPort !== previousWeb) throw new RpcError('PRECONDITION_FAILED', 'Unpublish it before changing the port inside the app')
		const publicPort = input?.port === undefined ? (installed?.port ?? containerPort) : Number(input.port)
		if (!Number.isInteger(publicPort) || publicPort < 1024 || publicPort > 65535 || RESERVED(publicPort)) throw new RpcError('BAD_REQUEST', 'Pick a port from 1024 up that this server doesn’t keep for itself')
		if (installed && publicPort !== installed.port) throw new RpcError('PRECONDITION_FAILED', 'Unpublish it before changing its port')
		const version = String(input?.version ?? installed?.version ?? '1').replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 40) || '1'
		let image = typeof input?.image === 'string' ? input.image.trim() : ''
		const binary = input?.binary
		if (binary && image) throw new RpcError('BAD_REQUEST', 'Pass a binary or an image, not both')
		if (!binary && !image) throw new RpcError('BAD_REQUEST', 'Pass an image or a binary to publish')
		let mcp = null
		if (input?.mcp) {
			mcp = parseMcp({...input.mcp, service: 'web'})
			if (!mcp) throw new RpcError('BAD_REQUEST', 'MCP needs a port, a path starting with /, and transport http or sse')
		}
		let apiHost = null
		let apiContainerPort = null
		let childPort = null
		let apiToken = null
		let assets = null
		if (binary) {
			const taken = new Set([publicPort])
			for (const other of state.apps) {
				if (other.id === id) continue
				if (other.port) taken.add(other.port)
				if (other.viewPort) taken.add(other.viewPort)
				for (const p of other.openPorts ?? []) taken.add(p)
			}
			const previousApi = installed?.openPorts?.[0]
			const avoidHost = new Set(taken)
			if (mcp?.port) avoidHost.add(mcp.port)
			apiHost = input?.apiPort === undefined ? (previousApi ?? nextHostPort(publicPort, avoidHost)) : Number(input.apiPort)
			if (!Number.isInteger(apiHost) || apiHost < 1024 || apiHost > 65535 || RESERVED(apiHost)) throw new RpcError('BAD_REQUEST', 'Pick an API port from 1024 up that this server doesn’t keep for itself')
			if (apiHost === publicPort) throw new RpcError('BAD_REQUEST', 'The job API needs its own port')
			if (mcp?.port && apiHost === mcp.port) throw new RpcError('BAD_REQUEST', 'The job API can’t use the MCP port')
			if (installed && previousApi !== undefined && apiHost !== previousApi) throw new RpcError('PRECONDITION_FAILED', 'Unpublish it before changing its API port')
			if ((!installed || previousApi !== apiHost) && (taken.has(apiHost) || !(await portFree(apiHost)))) throw new RpcError('CONFLICT', `Port ${apiHost} is already in use`)
			const avoid = new Set([containerPort])
			if (mcp?.port) avoid.add(mcp.port)
			apiContainerPort = bumpPort(containerPort >= 65535 ? 1 : containerPort + 1, avoid)
			childPort = bumpPort(17860, new Set([...avoid, apiContainerPort]))
			if (!apiContainerPort || !childPort) throw new RpcError('BAD_REQUEST', 'No free port inside the app')
			apiToken = installed?.defaultPassword || randomBytes(32).toString('base64url')
			if (input?.assets) assets = await assertAssets(input.assets)
			image = await buildRuntimeImage(id, version, await assertBinary(binary), {webPort: containerPort, apiPort: apiContainerPort, childPort}, assets)
		} else if (!IMAGE_REF.test(image) || image.includes('..')) throw new RpcError('BAD_REQUEST', 'That image name can’t be published')
		const stores = await registry()
		if (stores.some((s) => s.url !== PUBLISHED_STORE && s.apps.some((a) => a.id === id))) throw new RpcError('CONFLICT', `${id} is already in another store`)
		const dir = storeDir(PUBLISHED_STORE)
		const appDirListing = join(dir, id)
		await mkdir(dir, {recursive: true, mode: 0o700})
		await writeFile(join(dir, 'omarchy-app-store.yml'), 'id: published\nname: Published on this server\n')
		await mkdir(appDirListing, {recursive: true})
		const envId = id.toUpperCase().replace(/[^A-Z0-9]/g, '_')
		const callPort = apiContainerPort ?? containerPort
		const internalUrl = `http://${id}_web_1:${callPort}`
		const listing = {
			manifestVersion: 1,
			id,
			name,
			tagline: String(input?.tagline ?? name).slice(0, 140),
			category: typeof input?.category === 'string' && /^[a-z0-9-]{1,32}$/.test(input.category) ? input.category : 'developer',
			version,
			port: publicPort,
			shared: true,
			web: {service: 'web', port: containerPort},
			developer: 'Published on this server',
			...(apiToken ? {defaultPassword: apiToken} : {}),
			...(apiHost ? {openPorts: [apiHost]} : {}),
			description: String(input?.description ?? (apiToken
				? `Published from an app on this server. Programs on this server call ${internalUrl} with the API token. On the local network that same token is required on port ${apiHost}. The web page stays behind sign-in.`
				: `Published from an app on this server. Other apps on the shared network call ${internalUrl}.`)).slice(0, 2000),
			...(mcp ? {mcp} : {}),
		}
		await writeFile(join(appDirListing, 'omarchy-app.yml'), YAML.stringify(listing))
		const service = apiToken
			? {
				image,
				restart: 'unless-stopped',
				environment: {
					WEB_PORT: String(containerPort),
					API_PORT: String(apiContainerPort),
					CHILD_PORT: String(childPort),
					PORT: String(childPort),
					OMARCHY_API_TOKEN: apiToken,
					APP_GATEWAY_KEY: deriveEntropy(`app-${id}-gateway`),
				},
				ports: [`${containerPort}:${containerPort}`, `0.0.0.0:${apiHost}:${apiContainerPort}`],
			}
			: {
				image,
				restart: 'unless-stopped',
				environment: {PORT: String(containerPort)},
				ports: [`${containerPort}:${containerPort}`],
			}
		if (image.startsWith('localhost/')) service.pull_policy = 'never'
		await writeFile(join(appDirListing, 'docker-compose.yml'), YAML.stringify({services: {web: service}}))
		const exportsText = apiToken
			? `export APP_${envId}_URL=${internalUrl}\nexport APP_${envId}_HOST=${id}_web_1\nexport APP_${envId}_PORT=${callPort}\nexport APP_${envId}_LAN_PORT=${apiHost}\nexport APP_${envId}_TOKEN='${apiToken}'\n`
			: `export APP_${envId}_URL=${internalUrl}\nexport APP_${envId}_HOST=${id}_web_1\nexport APP_${envId}_PORT=${containerPort}\n`
		await writeFile(join(appDirListing, 'exports.sh'), exportsText)
		if (installed && apiToken && !installed.defaultPassword) installed.defaultPassword = apiToken
		dropRegistry()
		if (installed) await update({appId: id})
		else {
			await install({appId: id, grant: []})
			await waitInstalled(id)
		}
		return {appId: id, name, image, version, store: PUBLISHED_STORE, url: internalUrl, port: publicPort, ...(apiToken ? {apiPort: apiHost, apiToken} : {}), updated: !!installed}
	}
	async function importCompose(input, ctx) {
		await ready
		if (ctx?.auth?.userId !== 'owner') throw new RpcError('FORBIDDEN', 'Only the server’s owner can import apps')
		let plan
		try {
			plan = importComposePlan(input?.compose, {name: input?.name, webService: input?.webService || null, webPort: input?.webPort || null})
		} catch (e) {
			throw new RpcError('BAD_REQUEST', e.message)
		}
		const stores = await registry()
		const keys = sameAppKeys({id: plan.id, name: plan.name, image: mainImage(YAML.stringify(plan.compose), plan.listing.web?.service)})
		for (const st of withoutDuplicates(stores, state.apps)) {
			if (st.url === COMPOSE_STORE) continue
			const same = st.apps.find((a) => sameAppKeys(a).some((k) => keys.includes(k)))
			if (same) {
				const here = state.apps.find((a) => a.id === same.id)
				throw new RpcError('CONFLICT', here ? `${same.name} is already installed. Open it from Apps.` : `${same.name} is already in the App Store (${st.meta?.name ?? 'another store'}). Install it from there, so there’s only one copy.`)
			}
		}
		const taken = (id) => state.apps.some((a) => a.id === id) || stores.some((st) => st.url !== COMPOSE_STORE && st.apps.some((a) => a.id === id))
		let id = plan.id
		for (let n = 2; taken(id); n++) id = `${plan.id.slice(0, 58)}-${n}`
		plan.listing.id = id
		if (plan.listing.web) {
			const used = new Set()
			for (const a of state.apps) for (const p of [a.port, a.viewPort, ...(a.openPorts ?? [])]) if (p) used.add(p)
			for (const st of stores) for (const a of st.apps) if (a.port) used.add(a.port)
			let port = plan.preferredPort && plan.preferredPort >= 1024 && !RESERVED(plan.preferredPort) && !used.has(plan.preferredPort) && (await portFree(plan.preferredPort)) ? plan.preferredPort : null
			for (let start = Math.max(1024, plan.preferredPort ?? 8000); !port; ) {
				const next = nextHostPort(start, used)
				if (!next) break
				if (await portFree(next)) port = next
				else (used.add(next), (start = next))
			}
			if (!port) throw new RpcError('CONFLICT', 'No free port for its web page')
			plan.listing.port = port
		}
		const dir = storeDir(COMPOSE_STORE)
		await mkdir(dir, {recursive: true, mode: 0o700})
		await writeFile(join(dir, 'omarchy-app-store.yml'), 'id: compose\nname: Imported Docker Compose\n')
		await mkdir(join(dir, id), {recursive: true})
		const before = await readFile(join(dir, id, 'omarchy-app.yml'), 'utf8').then((t) => addedAtOf(YAML.parse(t)?.addedAt), () => null)
		plan.listing.addedAt = new Date(before ?? Date.now()).toISOString()
		await writeFile(join(dir, id, 'docker-compose.yml'), YAML.stringify(plan.compose))
		await writeFile(join(dir, id, 'omarchy-app.yml'), YAML.stringify(plan.listing))
		dropRegistry()
		return {appId: id, name: plan.name, port: plan.listing.port ?? null}
	}
	async function removeComposeImport(input, ctx) {
		await ready
		if (ctx?.auth?.userId !== 'owner') throw new RpcError('FORBIDDEN', 'Only the server’s owner can import apps')
		const id = String(input?.appId ?? '')
		if (!APP_ID.test(id)) throw new RpcError('BAD_REQUEST', 'That isn’t an app id')
		const listing = join(storeDir(COMPOSE_STORE), id)
		if (!(await exists(listing))) throw new RpcError('NOT_FOUND', 'That app wasn’t imported')
		const installed = state.apps.find((a) => a.id === id)
		if (installed && installed.store === COMPOSE_STORE) throw new RpcError('PRECONDITION_FAILED', `Uninstall ${installed.name} first`)
		await rm(listing, {recursive: true, force: true})
		dropRegistry()
		return true
	}
	async function unpublish(input, ctx) {
		await ready
		assertOwner(ctx?.auth)
		const id = String(input?.appId ?? '')
		if (!APP_ID.test(id)) throw new RpcError('BAD_REQUEST', 'Use a short lowercase id, such as field-service')
		const installed = state.apps.find((a) => a.id === id)
		const listing = join(storeDir(PUBLISHED_STORE), id)
		if (installed && installed.store !== PUBLISHED_STORE) throw new RpcError('PRECONDITION_FAILED', `${installed.name} did not come from the published store`)
		if (!installed && !(await exists(listing))) throw new RpcError('NOT_FOUND', 'That app isn’t published')
		if (installed) await uninstall({appId: id})
		await rm(listing, {recursive: true, force: true})
		dropRegistry()
		return true
	}

	// Restoring apps' LAN addresses after boot starts once ready, but nothing waits on it: requests, and
	// the server coming up, need only ready.
	const lanReady = ready.then(async () => {
		if (closed || stateDamaged) return
		await restoreAppLanAfterBoot()
	})
	lanReady.catch((error) => console.error('[omarchyd] app lan boot', error?.message ?? error))

	return {
		ready,
		lanReady,
		bindJobs,
		usage,
		refreshUsage,
		mcpTargets,
		shellFor,
		remoteOn,
		remoteUsbInventory,
		remoteUsbBind,
		remoteUsbUnbind,
		checkSession,
		issueSession,
		sessionCookie,
		async revokePasses(userId) {
			state.passGen = {...(state.passGen ?? {}), [userId]: (state.passGen?.[userId] ?? 0) + 1}
			await save()
			return issueSession(userId)
		},
		async uninstallAll() {
			for (let round = 0; round < 20 && state.apps.length; round++) {
				const before = state.apps.length
				for (const a of [...state.apps]) await uninstall({appId: a.id}).catch(() => {})
				if (state.apps.length === before) break
			}
			await stopTorIfIdle(null)
			state.passGen = {}
			await save()
			return state.apps.length
		},
		healPartial,
		close: () => {
			closed = true
			clearInterval(healTimer)
			publishServer?.close()
			systemApps?.close()
			secure.close()
			for (const id of [...gateways.keys()]) closeGateway(id)
		},
		importedStoreDir: storeDir(IMPORTED_STORE),
		composeStoreDir: storeDir(COMPOSE_STORE),
		publishedStoreDir: storeDir(PUBLISHED_STORE),
		publishSock,
		authenticatePublish,
		appDirFor: (id) => appDir(id),
		installed: (id) => state.apps.some((a) => a.id === id && a.state !== 'error'),
		async clearFailed(id) {
			await ready
			if (state.apps.some((a) => a.id === id && a.state === 'error')) await uninstall({appId: id})
		},
		async installImported(id) {
			dropRegistry()
			const plan = await installPlan(id)
			const grant = new Set()
			for (const a of plan) for (const p of await permissionsOf({...a, folderIds: [], folders: {}})) grant.add(p.id)
			if (grant.has('refused')) throw new RpcError('FORBIDDEN', 'It uses folders this server never gives an app')
			await install({appId: id, grant: [...grant]}, {ownerReviewed: true})
		},
		importState(id) {
			const a = state.apps.find((x) => x.id === id)
			if (!a) return {done: true, error: 'It wasn’t installed'}
			return {done: a.state !== 'installing' && !busy.has(id), error: a.state === 'error' ? a.error || 'It didn’t install' : null}
		},
		async backupTargets() {
			await ready
			const live = await liveStates().catch(() => new Map())
			return state.apps
				.filter((a) => !a.system && a.state !== 'installing' && a.state !== 'error')
				.map((a) => ({id: a.id, name: a.name, dir: appDir(a.id), running: (live.get(a.id) ?? a.state) === 'running'}))
		},
		pauseForBackup: (id) => lifecycle(['stop'], 'stopping')({appId: id}),
		resumeAfterBackup: (id) => lifecycle(['up', '-d'], 'starting')({appId: id}),
		async usbBindings() {
			await ready
			const live = await liveStates().catch(() => new Map())
			return state.apps.map((a) => ({
				kind: 'app',
				id: a.id,
				name: a.name,
				devices: a.usbDevices ?? [],
				running: (live.get(a.id) ?? a.state) === 'running',
				liveIds: Array.isArray(a.usbApplied) && a.usbApplied.length && (a.usbDevices ?? []).every((d) => a.usbApplied.includes(d.id)) && a.usbApplied.length === (a.usbDevices ?? []).length ? a.usbApplied : [],
			}))
		},
		async bindUsb(id, rec) {
			await ready
			const app = findInstalled(id)
			if (app.system) throw new RpcError('PRECONDITION_FAILED', `${app.name} runs on the server itself, not in a container.`)
			if (!(app.usbDevices ?? []).some((d) => d.id === rec.id)) app.usbDevices = [...(app.usbDevices ?? []), rec]
			await save()
			return app
		},
		async unbindUsb(id, deviceId) {
			await ready
			const app = findInstalled(id)
			app.usbDevices = (app.usbDevices ?? []).filter((d) => d.id !== deviceId)
			await save()
			return app
		},
		async resyncOidcClients() {
			await ready
			for (const app of state.apps) {
				if (!app.oidc?.enabled || app.system || app.state === 'error' || busy.has(app.id)) continue
				const spec = await resolveSpecForApp(app).catch(() => null)
				if (!spec) continue
				const path = oidcFile(app.id)
				const before = await readFile(path, 'utf8').catch(() => '')
				await writeOidcOverlay(app, spec).catch(() => {})
				const after = await readFile(path, 'utf8').catch(() => '')
				if (before !== after && !busy.has(app.id) && (await liveState(app).catch(() => 'stopped')) === 'running') {
					await compose(app, 'up', '-d').catch((e) => console.error(`[omarchyd] oidc resync ${app.id}:`, e.message))
					if (app.lanIdentity) await attachAppMacvlan(app).catch((e) => console.error(`[omarchyd] oidc resync lan ${app.id}:`, e.message))
				}
			}
		},
		procedures: {
			'apps.list': {kind: 'query', run: list},
			'apps.hostLan': {kind: 'query', run: hostLan},
			'apps.movePreview': {kind: 'query', run: (input) => movePreview(input)},
			'apps.move': {kind: 'mutation', run: (input, ctx) => move(input, ctx)},
			'apps.moveCancel': {kind: 'mutation', run: (input) => moveCancel(input)},
			'apps.install': {kind: 'mutation', run: install},
			'apps.oidcStatus': {
				kind: 'query',
				run: async (input) => {
					await ready
					const app = findInstalled(String(input?.appId ?? ''))
					if (app.system || !oidc) return {supported: false, enabled: false}
					const spec = await resolveSpecForApp(app)
					if (!spec) return {supported: false, enabled: false}
					const managed = await oidc.getAppClient(app.id)
					const issuerUrl = await effectiveIssuerForApp()
					return {
						supported: true,
						mode: spec.mode,
						enabled: Boolean(app.oidc?.enabled && managed),
						note: spec.note || '',
						issuerUrl,
						discoveryUrl: issuerUrl ? `${issuerUrl}/.well-known/openid-configuration` : '',
						clientId: managed?.client.id ?? null,
						clientSecret: null,
						redirectUris: managed?.client.redirectUris ?? [],
					}
				},
			},
			'apps.setOidc': {
				kind: 'mutation',
				run: async (input) => {
					await ready
					const app = findInstalled(String(input?.appId ?? ''))
					if (app.system) throw new RpcError('PRECONDITION_FAILED', `${app.name} doesn’t run in a container.`)
					if (!oidc) throw new RpcError('PRECONDITION_FAILED', 'OIDC provider isn’t available on this server')
					if (busy.has(app.id)) throw new RpcError('CONFLICT', `${app.name} is busy`)
					const spec = await resolveSpecForApp(app)
					if (!spec) throw new RpcError('PRECONDITION_FAILED', `${app.name} doesn’t have a My Own Data Center SSO integration`)
					const enable = !!input?.enabled
					const issuerHint = typeof input?.issuerUrl === 'string' ? input.issuerUrl.trim() : ''
					const prevOidc = app.oidc ? {...app.oidc} : undefined
					const prevOverlay = await readFile(oidcFile(app.id)).catch(() => null)
					let createdFreshClient = false
					let revealedSecret = null
					busy.set(app.id, {state: 'restarting'})
					try {
						const wasRunning = (await liveState(app)) === 'running'
						if (enable) {
							const res = await writeOidcOverlay(app, spec, {issuerHint, forceEnabled: true})
							createdFreshClient = Boolean(res?.created)
							revealedSecret = res?.clientSecret ?? null
							app.oidc = {enabled: true, mode: spec.mode}
						} else {
							delete app.oidc
							oidcRuntimeVars.delete(app.id)
							await rm(oidcFile(app.id), {force: true}).catch(() => {})
							await oidc.removeAppClient(app.id)
						}
						await save()
						if (wasRunning && (await exists(join(appDir(app.id), 'compose.omarchy.yml')))) {
							await compose(app, 'up', '-d', '--force-recreate')
							if (app.lanIdentity) await attachAppMacvlan(app)
							markStarted(app.id)
						}
					} catch (error) {
						if (enable) {
							if (prevOidc) app.oidc = prevOidc
							else delete app.oidc
							oidcRuntimeVars.delete(app.id)
							if (prevOverlay) await writeAtomic(oidcFile(app.id), prevOverlay, {mode: 0o600}).catch(() => {})
							else await rm(oidcFile(app.id), {force: true}).catch(() => {})
							if (createdFreshClient) await oidc.removeAppClient(app.id).catch(() => {})
							await save().catch(() => {})
						}
						throw error
					} finally {
						busy.delete(app.id)
					}
					const managed = enable ? await oidc.getAppClient(app.id) : null
					const issuerUrl = await effectiveIssuerForApp(issuerHint)
					return {
						supported: true,
						mode: spec.mode,
						enabled: enable,
						note: spec.note || '',
						issuerUrl,
						discoveryUrl: issuerUrl ? `${issuerUrl}/.well-known/openid-configuration` : '',
						clientId: managed?.client.id ?? null,
						clientSecret: enable ? revealedSecret : null,
						redirectUris: managed?.client.redirectUris ?? [],
					}
				},
			},
			'apps.installReview': {
				kind: 'query',
				run: async (input) => {
					const plan = await installPlan(String(input?.appId ?? '')).catch(() => [])
					const also = plan.slice(0, -1).map((a) => ({id: a.id, name: a.name, icon: a.icon}))
					const access = []
					const libraryRows = []
					for (const a of plan) {
						const proposed = new Map()
						for (const f of Array.isArray(input?.folders) ? input.folders : []) {
							if (f?.appId !== a.id || typeof f.path !== 'string') continue
							const path = f.path.replace(/\/+$/, '')
							if (path.startsWith('/')) proposed.set(String(f.id), path)
						}
						const chosen = folderChoices(a.folders)
						const folderIds = chosen.map((f) => f.id)
						const folders = Object.fromEntries(chosen.map((f) => [f.id, proposed.get(f.id) || join(home, f.suggest || f.id)]))
						const file = a.folder ? await readYaml(a.folder, COMPOSE_FILES).catch(() => null) : null
						const text = file ? await readFile(join(a.folder, file.name), 'utf8').catch(() => '') : ''
						const libs = libraryFoldersIn(text)
						const libraries = {}
						for (const lib of libs) if (proposed.has(lib.id)) libraries[lib.variable] = proposed.get(lib.id)
						for (const lib of libs) libraryRows.push({id: lib.id, label: lib.label, detail: 'Where it keeps these files.', suggest: join(home, lib.suggest), appId: a.id, appName: a.name, initial: 'home'})
						for (const p of await permissionsOf({...a, folderIds, folders, ...(Object.keys(libraries).length ? {libraries} : {})})) access.push({...p, appId: a.id, appName: a.name})
					}
					const setup = []
					for (const a of plan) if (a.system && systemApps?.setup) { const s = await systemApps.setup(a.id); if (s) setup.push({...s, appId: a.id, appName: a.name}) }
					const folders = [...plan.flatMap((a) => (a.folders ?? []).map((f) => ({...f, appId: a.id, appName: a.name, suggest: f.suggest ? join(home, f.suggest) : null}))), ...libraryRows]
					const target = plan.at(-1)
					const oidcSpec = oidc && target && !target.system ? resolveAppOidcSpec(target.id, target.manifestOidc) : null
					const oidcStatus = oidcSpec ? await oidc.procedures['oidc.status'].run().catch(() => null) : null
					const oidcInfo = oidcSpec
						? {
								supported: true,
								mode: oidcSpec.mode,
								note: oidcSpec.note || '',
								issuerUrl: oidcStatus?.issuerUrl || '',
								defaultOn: oidcSpec.mode === 'auto',
							}
						: null
					const onThisServer = installTargetId(input?.target) === null
					const folderChecks = []
					if (onThisServer) {
						for (const f of Array.isArray(input?.folders) ? input.folders : []) {
							if (typeof f?.path !== 'string' || f.appId == null || f.id == null) continue
							const path = f.path.trim().replace(/\/+$/, '')
							if (!folderAllowed(path, home)) continue
							folderChecks.push({appId: String(f.appId), id: String(f.id), path, ok: await pathUsable(path, home)})
						}
					}
					let resource = null
					if (resourceGate) {
						const imageBytes = await installImageBytes(plan)
						resource = await resourceGate.preview({operation: 'app.install', machineId: 'server', ...installProposal(plan, imageBytes)}).catch((error) => ({verdict: 'reject', reasons: [error.message]}))
					}
					return {requiredFolders: [], gpuAccess: false, alsoInstalls: also, permissions: access, setup, folders, home, ...(resource ? {resource} : {}), ...(onThisServer ? {folderChecks} : {}), ...(oidcInfo ? {oidc: oidcInfo} : {})}
				},
			},
			'apps.uninstall': {kind: 'mutation', run: uninstall},
			'apps.start': {kind: 'mutation', run: lifecycle(['up', '-d'], 'starting')},
			'apps.stop': {kind: 'mutation', run: lifecycle(['stop'], 'stopping')},
			'apps.restart': {kind: 'mutation', run: lifecycle(['restart'], 'restarting')},
			'apps.update': {kind: 'mutation', run: update},
			'apps.ports': {kind: 'query', run: async (input) => (await ready, portsOf(findInstalled(String(input?.appId ?? ''))))},
			'apps.setPorts': {kind: 'mutation', run: setPorts},
			'apps.setExpose': {kind: 'mutation', run: setExpose},
			'apps.publish': {kind: 'mutation', run: publish},
			'apps.importCompose': {kind: 'mutation', run: importCompose},
			'apps.removeComposeImport': {kind: 'mutation', run: removeComposeImport},
			'apps.unpublish': {kind: 'mutation', run: unpublish},
			'apps.updates': {kind: 'query', run: updates},
			'apps.logs': {
				kind: 'query',
				run: async (input) => {
					await ready
					const id = String(input?.appId ?? '')
					const max = Math.min(Number(input?.maxOutputBytes) || 200_000, 1_000_000)
					const local = state.apps.find((app) => app.id === id)
					if (!local) {
						const remote = await remoteOf(id)
						const data = await controlRemote(remote, 'logs')
						const text = typeof data?.logs === 'string' ? data.logs : ''
						return text.length > max ? text.slice(-max) : text
					}
					const app = local
					const text = app.system ? await systemApps.logs(app) : await compose(app, 'logs', '--no-color', '--tail', '500')
					return text.length > max ? text.slice(-max) : text
				},
			},
			'apps.trackOpen': {
				kind: 'mutation',
				run: async (input) => {
					const id = String(input?.appId ?? '')
					if (!state.apps.some((a) => a.id === id)) return true
					state.recent = [id, ...state.recent.filter((r) => r !== id)].slice(0, 12)
					await save()
					return true
				},
			},
			'apps.recentlyOpened': {kind: 'query', run: async () => (await ready, state.recent.filter((id) => state.apps.some((a) => a.id === id)))},
			'apps.probe': {kind: 'query', run: async (input) => (await ready, probeApp(String(input?.appId ?? '')))},
			'apps.accessTicket': {
				kind: 'mutation',
				run: async (input, {auth}) => {
					const found = await pageTarget(String(input?.appId ?? ''))
					const app = found.app
					const t = randomBytes(24).toString('base64url')
					for (const [k, v] of tickets) if (v.exp < Date.now()) tickets.delete(k)
					tickets.set(t, {appId: app.id, userId: auth.userId, exp: Date.now() + 60_000})
					const port = found.remote ? app.viewPort : app.viewPort && (input?.view || !app.internalPort) ? app.viewPort : app.port
					return {ticket: t, port, path: appPath(app.path)}
				},
			},
			'appStore.registry': {kind: 'query', run: async () => withoutDuplicates(await registry(), state.apps).map(({url, meta, apps}) => ({url, meta, apps: apps.map(toList)}))},
			'appStore.app': {
				kind: 'query',
				run: async (input) => {
					const src = await findInRegistry(String(input?.appId ?? ''))
					if (!src) throw new RpcError('NOT_FOUND', 'That app isn’t in your stores')
					const a = toDetail(src)
					if (!Array.isArray(a.permissions)) a.permissions = (await permissionsOf(src)).map((p) => p.id)
					return a
				},
			},
			'appStore.refresh': {kind: 'mutation', run: async () => ((await registry({refresh: true})).reduce((n, s) => n + s.apps.length, 0))},
			'appStore.repositories': {
				kind: 'query',
				run: async () => {
					await ready
					const localDefault = defaultStores.find((d) => /^file:\/\//.test(d.url))
					const localNorm = localDefault ? normalize(localDefault.url).toLowerCase() : null
					return state.stores.map(({url, meta, name, localDefault: isLocal, token}) => ({
						url,
						meta: meta ?? {id: url, name: name ?? url.split('/').pop()},
						...(isLocal || (localNorm && url.toLowerCase() === localNorm) ? {replaces: DEFAULT_STORES[0].url} : {}),
						...(typeof token === 'string' && token ? {authenticated: true} : {}),
					}))
				},
			},
			'appStore.addRepository': {
				kind: 'mutation',
				run: async (input) => {
					await ready
					const localDefault = defaultStores.find((d) => /^file:\/\//.test(d.url))
					let url = normalize(input?.url)
					if (localDefault && isGithubAppStore(url)) url = normalize(localDefault.url)
					checkUrl(url)
					const auth = parseStoreAuth(input)
					return lock(`store:${url.toLowerCase()}`, async () => {
						if (state.stores.some((s) => s.url.toLowerCase() === url.toLowerCase())) throw new RpcError('CONFLICT', 'That store is already added')
						const key = url.toLowerCase()
						if (auth) pendingStoreAuth.set(key, auth)
						try {
							try {
								await rm(storeDir(url), {recursive: true, force: true})
								await syncStore(url)
							} catch {
								await rm(storeDir(url), {recursive: true, force: true})
								throw new RpcError('BAD_REQUEST', storeDownloadError(auth))
							}
							let loaded
							try {
								loaded = await loadStore(url)
							} catch (e) {
								await rm(storeDir(url), {recursive: true, force: true})
								throw e
							}
							state.stores.push({
								url,
								meta: loaded.meta,
								syncedAt: Date.now(),
								...(auth ? {token: auth.token, ...(auth.username ? {username: auth.username} : {})} : {}),
								...(localDefault && url.toLowerCase() === normalize(localDefault.url).toLowerCase() ? {localDefault: true} : {}),
							})
							dropRegistry()
							await save()
							return true
						} finally {
							pendingStoreAuth.delete(key)
						}
					})
				},
			},
			'appStore.removeRepository': {
				kind: 'mutation',
				run: async (input) => {
					await ready
					const url = normalize(input?.url)
					const s = state.stores.find((x) => x.url.toLowerCase() === url.toLowerCase())
					if (!s) throw new RpcError('NOT_FOUND', 'That store isn’t added')
					state.stores = state.stores.filter((x) => x !== s)
					await rm(storeDir(s.url), {recursive: true, force: true})
					dropRegistry()
					await save()
					return true
				},
			},
		},
	}
}
