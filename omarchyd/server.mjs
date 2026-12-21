// omarchyd: the My Own Data Center backend. It listens on localhost only; the Touch web server in front
// of it is the one thing that faces the network. Runs as the owner's own user, not root.
import {endProcesses, readProcesses} from './processes.mjs'
import {ICON_SIZES, KINDS as LOOK_KINDS, createLooks} from './looks.mjs'
import {execFile} from 'node:child_process'
import {lstat, mkdir, readFile, readdir, readlink, realpath, rm, stat, symlink, unlink, writeFile} from 'node:fs/promises'
import {randomBytes} from 'node:crypto'
import {AsyncLocalStorage} from 'node:async_hooks'
import http from 'node:http'
import {fileURLToPath} from 'node:url'
import net from 'node:net'
import os from 'node:os'
import {dirname, extname, join} from 'node:path'

import {openAccounts} from './accounts.mjs'
import {createAlertRelay} from './alert-relay.mjs'
import {writeAtomic} from './atomic.mjs'
import {createAssistant} from './assistant.mjs'
import {createBackups} from './backups.mjs'
import {handleUnlockKeyRequest} from './unlock-key.mjs'
import {createUnraid} from './unraid.mjs'
import {APP_COOKIE, createApps} from './apps.mjs'
import {contentDisposition, createFiles} from './files.mjs'
import {createFileTransfer} from './file-transfer.mjs'
import {installTargetId} from './install-target.mjs'
import {fileUrl, localGitDir} from './local-source.mjs'
import {createMachines} from './machines.mjs'
import {createLinkSpeeds} from './link-speeds.mjs'
import {createPlaces} from './places.mjs'
import {computerLoginctl, guestLoginctl, readPlaces, readRequestEvents, readSignIns, signInTargets} from './home-reads.mjs'
import {createContainers} from './containers.mjs'
import {createOmarchyTheme} from './omarchy-theme.mjs'
import {createOmarchyPlugins} from './omarchy-plugins.mjs'
import {createClips} from './clips.mjs'
import {bindAccountNotice, createToasts} from './toasts.mjs'
import {createTransfers} from './transfers.mjs'
import {closeReason, connectorScriptName, createConnector, sendWolPacket, terminalUpgradePlan} from './connector.mjs'
import {createFullDisks} from './full-disks.mjs'
import {createNetboot} from './netboot.mjs'
import {createNetbootImages} from './netboot-images.mjs'
import {connectorInstallCommand} from './guest-install.mjs'
import {shapeFleetAddresses} from './fleet-addresses.mjs'
import {createStorage} from './storage.mjs'
import {createUsb, listHostUsb} from './usb.mjs'
import {TAB_NAME, createTerminalSessions, createTmux, terminalPlace} from './terminal.mjs'
import {attachServerRuntime} from './runtimeTask.mjs'
import {createUpdater} from './updater.mjs'
import {createSystemApps} from './system-apps.mjs'
import {controlHostService, hostServiceLogs, listHostServices} from './host-services.mjs'
import {createTailscale} from './tailscale.mjs'
import {createKubernetes} from './kubernetes.mjs'
import {allowUploadBody} from './upload-body.mjs'
import {createConnect} from './connect.mjs'
import {createOidc} from './oidc.mjs'
import {createHyprland, isVncInput} from './hyprland.mjs'
import {browserSessionCookie, deploymentHttps} from './cookies.mjs'
import {authorityInfo, readPolicy, rotateAuthority, tlsContext, writePolicy} from './tls.mjs'
import {RpcError, handleRpc, sendError, sendJson} from './rpc.mjs'
import {createHermes} from './hermes.mjs'
import * as system from './system.mjs'
import {createDayHistory} from './dayHistory.mjs'
import {createSampler} from './stats.mjs'
import {createOsInfo} from './os-info.mjs'
import {createPosture} from './posture.mjs'
import {liveUpdateReady} from './updateReady.mjs'
import {createKeyboardLayout} from './keyboard-layout.mjs'
import {createMachineTabs} from './machineTabs.mjs'
import {classifyTarget, containerPaceId, createPollPace, paceIdShape} from './poll-pace.mjs'
import {WebSocketServer} from 'ws'
import {viewerBackpressure} from './backpressure.mjs'
import {nixCacheConfText, readNixCache, writeNixCache} from './nix-cache.mjs'
import {isNixosOs, writeCacheFragment} from './nixos-config.mjs'

export const OMARCHYD_VERSION = '0.9.167'
// Written by install.sh when the owner turns on unattended boot: the disk then unlocks itself at boot.
export const UNATTENDED_BOOT_CONF = '/etc/mkinitcpio.conf.d/zz-modc-unattended.conf'

// Hosts already written down for this server. Not the Host header of whoever just connected.
function explicitIssuerHosts(settings, security, extra) {
	const names = []
	for (const src of [settings, security]) {
		if (!src || typeof src !== 'object') continue
		for (const key of ['allowedHosts', 'issuerHosts']) if (Array.isArray(src[key])) names.push(...src[key])
	}
	const more = typeof extra === 'function' ? extra() : extra
	if (Array.isArray(more)) names.push(...more)
	return names
}

export async function startOmarchyd({port = 2021, host = '127.0.0.1', dataDir, tlsDir: sharedTlsDir = null, home = os.homedir(), webPort = 7780, machineOptions = {}, containerOptions = {}, kubernetesOptions = {}, appOptions = {}, storageOptions = {}, updaterOptions = {}, pluginOptions = {}, themeOptions = {}, assistantOptions = {}, usbOptions = {}, netbootOptions = {}, backupOptions = {}, unraidOptions = {}, tailscaleOptions = {}, oidcOptions = {}, connectOptions = {}, hyprlandOptions = {}, keyboardOptions = {}, terminalTmux = process.env.NODE_TEST_CONTEXT ? null : undefined, desktopVncPort = 5900, viewerStallMs = undefined, desktopVncSocket = join(process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? ''}`, 'omarchy-server', 'desktop-vnc.sock')}) {
	const sourceDir = localGitDir('OMARCHY_SERVER_SOURCE', process.env.OMARCHY_SERVER_SOURCE)
	const storeDir = localGitDir('OMARCHY_SERVER_APP_STORE', process.env.OMARCHY_SERVER_APP_STORE)
	const appDir = fileURLToPath(new URL('..', import.meta.url))
	const startedAt = Date.now()
	const revision = await new Promise((resolve) => {
		execFile('git', ['-C', appDir, 'rev-parse', '--short', 'HEAD'], {timeout: 5_000}, (err, stdout) => {
			const sha = String(stdout ?? '').trim()
			resolve(err || !/^[0-9a-f]{7,40}$/i.test(sha) ? undefined : sha)
		})
	})
	const accounts = await openAccounts(dataDir)
	// Security settings kept by omarchyd itself (the https setting lives with the certificates,
	// where the web server reads it too). Only a plain object is settings: a string or array is
	// valid JSON, but spreading it would pollute this object and the next save would overwrite the
	// file. An empty, invalid, or non-object file starts locked and is not rewritten. Any other
	// read error stops startup. The log names the file only, never its path or contents.
	// Read this before apps and machines start: they write state in the background, and an
	// unreadable file must fail before those writes are in flight.
	const securityFile = join(dataDir, 'security.json')
	let saved = {}
	let badSecurity = false
	try {
		const parsed = JSON.parse(await readFile(securityFile, 'utf8'))
		if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) saved = parsed
		else badSecurity = true
	} catch (e) {
		if (e instanceof SyntaxError) badSecurity = true
		else if (e.code !== 'ENOENT') throw e
	}
	if (badSecurity) console.error('[omarchyd] security.json is empty or invalid and was left unchanged')
	let security = {lockAfterRemote: true, ...saved}
	let connector
	const files = createFiles({
		home,
		dataDir,
		// Null until the swarm has loaded. A missing id means that computer is gone, so its favorites go too.
		enrolledIds: () => connector?.enrolledIds?.() ?? null,
	})
	const defaultStores = storeDir ? [{url: fileUrl(storeDir)}] : undefined
	const catalogUrl = storeDir ? fileUrl(join(storeDir, 'machines', 'catalog.json')) : undefined
	// Filled in once usb exists: removing an app or machine takes its attached sticks' udev rules out.
	let usbReleased = async () => {}
	// Filled in once chats, clips, and transfers exist. Until then it returns false and the sweep waits.
	let forgetGuests = null
	let forgetContainers = null
	// The account a machines.* request came from, for the machine's task history. It follows the
	// request through its awaits, so machines.mjs needs no account passed into each action.
	const taskAsker = new AsyncLocalStorage()
	const pace = createPollPace({file: join(dataDir, 'poll-pace.json')})
	const looks = createLooks({dataDir})
	await pace.load()
	const machineTabs = createMachineTabs({file: join(dataDir, 'machine-tabs.json')})
	await machineTabs.load()
	const keyboard = createKeyboardLayout({file: join(dataDir, 'keyboard-layout.json'), dir: join(dataDir, 'keyboard-layout'), ...keyboardOptions})
	await keyboard.load()
	let backupsApi = null
	const systemStore = {
		storeGuestBackup: (input) => backupsApi?.storeGuestBackup?.(input),
		listGuestBackups: (input) => backupsApi?.listGuestBackups?.(input) ?? [],
		fetchGuestBackup: (input) => backupsApi?.fetchGuestBackup?.(input),
		deleteGuestBackup: (input) => backupsApi?.deleteGuestBackup?.(input),
		localGuestKeep: () => backupsApi?.localGuestKeep?.() ?? null,
	}
	const machines = createMachines({
		dataDir,
		taskActor: () => taskAsker.getStore() ?? null,
		files,
		systemStore,
		usbReleased: (devices) => usbReleased(devices),
		...(catalogUrl ? {catalogUrl} : {}),
		isOwner: (ctx) => accounts.getUser(ctx?.auth?.userId)?.role === 'owner',
		connector: {
			pair: (input) => connector.procedures['swarm.pair'].run(input),
			list: () => connector.procedures['swarm.list'].run(),
			call: (id, name, args, timeout, onProgress) => connector.call(id, name, args, timeout, onProgress),
			pullBackup: (id, spec, writeChunk) => connector.backup.pull(id, spec, writeChunk),
			pushBackup: (id, spec, size, readChunk) => connector.backup.push(id, spec, size, readChunk),
			progress: (id) => connector.progress(id),
			caCertificate: () => connector.caCertificate(),
			releaseGuests: (id) => connector?.releaseGuests?.(id),
			releaseAbsentGuests: (ids) => connector?.releaseAbsentGuests?.(ids),
		},
		forgetGuests: (info) => (typeof forgetGuests === 'function' ? forgetGuests(info) : false),
		...machineOptions,
		pace,
	})
	// Containers (LXC through per-user Incus): list/status for everyone; Incus mutations owner-only.
	// Connector install uses the local swarm (bound below once createConnector runs).
	const containers = createContainers({
		reservedPorts: [port, webPort],
		backupsDir: join(dataDir, 'container-backups'),
		dataDir,
		files,
		connector: {
			pair: (input) => connector.procedures['swarm.pair'].run(input),
			list: () => connector.procedures['swarm.list'].run(),
			call: (id, name, args, timeout) => connector.call(id, name, args, timeout),
			pullBackup: (id, spec, writeChunk) => connector.backup.pull(id, spec, writeChunk),
			pushBackup: (id, spec, size, readChunk) => connector.backup.push(id, spec, size, readChunk),
			caCertificate: () => connector.caCertificate(),
			releaseContainers: (name) => connector?.releaseContainers?.(name),
			releaseHostContainer: (name, hostId) => connector?.releaseHostContainer?.(name, hostId),
			releaseAbsentContainers: (names, hostId) => connector?.releaseAbsentContainers?.(names, hostId),
		},
		forgetContainers: (info) => (typeof forgetContainers === 'function' ? forgetContainers(info) : false),
		liveMachineNames: () => machines.machineLabels(),
		systemStore,
		...containerOptions,
		pace,
	})
	// Kubernetes (k3s): read-only nodes and workloads from this user's kubeconfig.
	const kubernetes = createKubernetes({home, ...kubernetesOptions})
	const storage = createStorage({dataDir, home, files, ...storageOptions})
	// Network boot (omarchyd/netboot.mjs): off until the owner turns it on in Settings.
	// Your own images for network boot, published from machines here (omarchyd/netboot-images.mjs).
	const netbootImages = createNetbootImages({
		dataDir,
		machineSource: (id) => machines.netbootSource(id),
		machineSink: (spec) => machines.netbootSink(spec),
		// First boot of a published image creates the account and enrolls the connector. The pairing
		// lasts 30 minutes. A ticket can stay open for a day, and a retry after that asks again.
		enroll: async (info) => {
			const pairing = await connector.procedures['swarm.pair'].run({
				terminal: true,
				desktop: true,
				manage: true,
				files: true,
				backup: true,
				name: String(info.name || info.username || '').slice(0, 60),
				ttl: 30 * 60_000,
			})
			const server = `https://${info.serverIp}:${pairing.port}`
			return connectorInstallCommand({
				source: pairing.source,
				server,
				ca: pairing.ca,
				token: pairing.token,
				allow: 'terminal,desktop,manage,files,backup',
				caPem: await connector.caCertificate(),
			})
		},
		...netbootOptions.images,
	})
	const netboot = createNetboot({
		dataDir,
		firewall: process.env.NODE_TEST_CONTEXT && netbootOptions.firewall == null ? null : storage.firewall,
		sendWol: sendWolPacket,
		serverName: () => os.hostname(),
		images: netbootImages,
		...netbootOptions,
	})
	const updater = createUpdater({appDir, dataDir, currentVersion: OMARCHYD_VERSION, webPort, ...(sourceDir ? {sourceDir} : {}), ...(storeDir ? {appStoreDir: storeDir} : {}), ...updaterOptions})
	// One certificate context for the app gateways and the Security settings. On a server this is
	// the folder the web server uses too (omarchyd/cli.mjs passes it), so apps are served with the
	// certificate your devices trust and the Security settings reach both. Before 0.9.13 omarchyd kept
	// its own in <data>/tls; a setting made there is carried over once.
	const tlsDir = appOptions.tlsDir ?? sharedTlsDir ?? join(dataDir, 'tls')
	if (tlsDir !== join(dataDir, 'tls')) await carryOverTls(join(dataDir, 'tls'), tlsDir)
	const secure = appOptions.secure ?? tlsContext({dir: tlsDir, lazy: true})
	// "Always use the secure address", read now so a sign-in before any app gateway starts still
	// sees it. Updated when the owner changes it. TLS material itself stays lazy.
	let httpsPolicy = (await readPolicy(tlsDir)).alwaysHttps
	const tlsOn = () => httpsPolicy || secure.policy?.()?.alwaysHttps === true
	// Apps that are part of the server itself (Tailscale), installed through the root helper.
	const systemApps = appOptions.systemApps !== undefined ? appOptions.systemApps || null : createSystemApps({helper: storage.helper})
	const settings = {hostname: os.hostname()}
	// Assigned just below. The getter is not read until a request, so startup does not wait on Tailscale.
	let tailscale
	const oidc = createOidc({
		dataDir,
		accounts,
		...oidcOptions,
		deviceHostname: () => settings.hostname,
		allowedHosts: () => explicitIssuerHosts(settings, security, oidcOptions.allowedHosts),
		tailscaleDns: () => tailscale.procedures['tailscale.status'].run().catch(() => null),
	})
	tailscale = createTailscale({...tailscaleOptions})
	// The connector is created later. These bindings are filled in once it exists, so an install
	// aimed at another machine is forwarded there instead of running on this server.
	let forwardInstall = async () => {
		throw new RpcError('PRECONDITION_FAILED', 'That computer can’t take this install yet.')
	}
	let remoteApps = async () => []
	let callAgent = async () => {
		throw new RpcError('PRECONDITION_FAILED', 'That computer can’t move an app yet.')
	}
	let appHost = async () => null
	let rememberRemoteApp = async () => {}
	let forgetRemoteApp = async () => {}
	let openAppRelay = async () => {
		throw new RpcError('PRECONDITION_FAILED', 'That computer can’t open this page yet.')
	}
	let noteRemoteView = async () => {}
	const apps = createApps({
		dataDir,
		home,
		webPort,
		firewall: storage.firewall,
		...(defaultStores ? {defaultStores} : {}),
		...appOptions,
		// An install stays "installing" until the firewall helper returns. That helper runs about
		// twenty ufw commands per port, so the install wait runs out and the next test finds the app
		// still busy. These tests stand in for podman already; ufw's own rules are tested with a
		// stand-in. A test that wants the helper passes appOptions.firewall.
		...(process.env.NODE_TEST_CONTEXT && appOptions.firewall == null ? {firewall: {open: async () => {}, close: async () => {}, lowPorts: async () => {}}} : {}),
		systemApps,
		tlsDir,
		secure,
		tlsOn,
		usbReleased: (devices) => usbReleased(devices),
		forwardInstall: (...args) => forwardInstall(...args),
		remoteApps: () => remoteApps(),
		callAgent: (...args) => callAgent(...args),
		appHost: (id) => appHost(id),
		rememberRemoteApp: (...args) => rememberRemoteApp(...args),
		forgetRemoteApp: (...args) => forgetRemoteApp(...args),
		openAppRelay: (...args) => openAppRelay(...args),
		noteRemoteView: (...args) => noteRemoteView(...args),
		oidc,
		getTailscaleStatus: () => tailscale.procedures['tailscale.status'].run().catch(() => null),
		// After appOptions, so a caller cannot turn this off. Only the owner may grant host access.
		// A missing account or any other role is refused, until accounts have finer roles.
		isOwner: (ctx) => accounts.getUser(ctx?.auth?.userId)?.role === 'owner',
	})
	// Backups need apps: to pause them while their files are saved, and to know where those files are.
	// …and the local swarm's connector (created further down), for computers that back up here.
	let transferApi = null
	const backups = createBackups({dataDir, home, files, apps, swarm: {agents: () => connector.backup.agents(), call: (...a) => connector.backup.call(...a), pull: (...a) => connector.backup.pull(...a), push: (...a) => connector.backup.push(...a), progress: (id) => connector.backup.progress(id)}, transfers: {begin: (...a) => transferApi?.begin(...a), progress: (...a) => transferApi?.progress(...a), finish: (...a) => transferApi?.finish(...a)}, ...backupOptions})
	backupsApi = backups
	// Move from Unraid: its shares, containers and VMs, brought over SSH.
	const unraid = createUnraid({dataDir, files, apps, machines, storage, ...unraidOptions})
	// MODC Connect: this installation paired with the owner's myowndatacenter.com account. Only check-ins
	// for now; it opens nothing. Tests never reach the website unless they pass their own fetch.
	const connect = createConnect({dataDir, accounts, version: OMARCHYD_VERSION, ...(process.env.NODE_TEST_CONTEXT ? {autoStart: false, fetchImpl: async () => Promise.reject(Object.assign(new Error('offline in tests'), {code: 'ENOTFOUND'})), tunnelOptions: {unitDir: join(dataDir, 'test-units'), systemPaths: [], sh: async () => ({ok: false, code: 1, out: '', err: ''})}, ssoOptions: {post: async () => Promise.reject(new Error('offline in tests'))}} : {}), ...connectOptions})
	const usb = createUsb({
		enumerate: () => listHostUsb(usbOptions),
		remoteUsb: {
			inventory: (computerId) => apps.remoteUsbInventory(computerId),
			bind: (computerId, appId, deviceId) => apps.remoteUsbBind(computerId, appId, deviceId),
			unbind: (computerId, deviceId) => apps.remoteUsbUnbind(computerId, deviceId),
		},
		guests: {
			bindings: async () => [...(await machines.usbBindings()), ...(await apps.usbBindings())],
			bind: (guest, rec) => (guest.kind === 'machine' ? machines.bindUsb(guest.id, rec) : apps.bindUsb(guest.id, rec)),
			unbind: (guest, deviceId) => (guest.kind === 'machine' ? machines.unbindUsb(guest.id, deviceId) : apps.unbindUsb(guest.id, deviceId)),
			liveAttach: (guest, rec) => (guest.kind === 'machine' ? machines.attachHostdev(guest.id, rec) : false),
			liveDetach: (guest, rec) => (guest.kind === 'machine' ? machines.detachHostdev(guest.id, rec) : false),
		},
		helper: (verb, args) => storage.helper(verb, args),
	})
	usbReleased = usb.release
	// Console tickets: single-use, 30 seconds, for the WebSocket bridge (same contract as before).
	const tickets = new Map()
	const hyprSocketsBySession = new Map() // sessionId -> Set<WebSocket>
	const hyprSseBySession = new Map() // sessionId -> Set<() => void>
	const allHyprSse = new Set() // Set<() => void>
	let factoryResetInProgress = false
	function revokeHyprSocket(ws, reason = 'Session ended') {
		try {
			if (typeof ws.__omarchyRevoke === 'function') {
				ws.__omarchyRevoke(1008, reason)
				return
			}
		} catch {}
		try {
			ws.close(1008, reason)
		} catch {}
	}
	function revokeSessionStreams(sessionId) {
		if (!sessionId) return
		for (const [tk, v] of tickets) {
			if (v.sessionId === sessionId) tickets.delete(tk)
		}
		const set = hyprSocketsBySession.get(sessionId)
		if (set) {
			hyprSocketsBySession.delete(sessionId)
			for (const ws of set) revokeHyprSocket(ws, 'Session ended')
		}
		const sseSet = hyprSseBySession.get(sessionId)
		if (sseSet) {
			hyprSseBySession.delete(sessionId)
			for (const stop of [...sseSet]) {
				try {
					stop()
				} catch {}
			}
		}
	}
	function revokeAllHyprStreams() {
		for (const [tk, v] of tickets) {
			if (v.target === 'hyprland') tickets.delete(tk)
		}
		for (const set of hyprSocketsBySession.values()) {
			for (const ws of set) revokeHyprSocket(ws, 'Session ended')
		}
		hyprSocketsBySession.clear()
		for (const stop of [...allHyprSse]) {
			try {
				stop()
			} catch {}
		}
		allHyprSse.clear()
		hyprSseBySession.clear()
	}
	const release = await system.osRelease()
	const osInfo = createOsInfo({release})
	const posture = createPosture()
	const updateReady = liveUpdateReady()

	// Live gauges: hardware is sampled on its own interval while a screen is reading.
	// The timer starts on the first read and stops about 15s after the last one,
	// so an idle server is not running nvidia-smi or podman stats.
	const sampler = createSampler({
		read: {
			cpu: () => system.cpuUsage(),
			memory: () => system.memoryUsage(),
			gpu: () => system.gpuUsage(),
			cpuPower: () => system.packagePower(),
			temp: () => system.cpuTemperature(),
			battery: () => system.batteryUsage(),
			disk: () => system.diskUsage(home, {dataDir}),
			uptime: async () => Math.round(os.uptime()),
			net: () => system.networkRates(),
			breakdown: async () => {
				try {
					apps.refreshUsage?.()
					return {apps: apps.usage?.() ?? [], machines: machines.usage?.() ?? []}
				} catch {
					return {apps: [], machines: []}
				}
			},
		},
	})
	// This server's day and week for its charts: one cheap point a minute, saved across restarts.
	// GPU percent and watts come from the points the sampler above already kept. Reading them
	// here does not count as a read, so it never starts a graphics reading.
	const dayHistory = createDayHistory({dataDir, home, live: () => sampler.history('1h')})
	void dayHistory.start().catch(() => {})
	void netbootImages.sweep().catch(() => {})
	void netboot.start().catch((e) => console.error('[omarchyd] network boot', e?.message ?? e))
	sampler.setIntervals(pace.hardware('server'))
	pace.subscribe(() => {
		sampler.setIntervals(pace.hardware('server'))
		connector?.pushPace?.()
	})

	// Assigned after the connector exists. Factory reset closes over this binding.
	let clips
	let toasts
	let transfers
	// Runs a machines.* procedure with its asker's account name on hand for the task history.
	const askedBy = ([name, p]) => [name, {...p, run: (input, ctx) => taskAsker.run(accounts.getUser(ctx?.auth?.userId)?.name ?? null, () => p.run(input, ctx))}]
	const ownerOnly = (auth, what = 'change the desktop’s theme') => {
		if (accounts.getUser(auth?.userId)?.role !== 'owner') throw new RpcError('FORBIDDEN', `Only the server’s owner can ${what}`)
	}
	const themeCall = async (fn) => {
		try {
			return await fn()
		} catch (e) {
			throw new RpcError(e.code === 'NOT_FOUND' ? 'NOT_FOUND' : 'PRECONDITION_FAILED', e.message)
		}
	}
	const signInCookies = (req, value, userId) => [browserSessionCookie(value, {secure: deploymentHttps(req, {tlsOn: tlsOn()})}), apps.sessionCookie(apps.issueSession(userId), req)]
	const noPace = 'That machine doesn’t have its own check rate.'
	async function assertPaceTarget(id) {
		const shape = paceIdShape(id)
		if (shape === 'server') return
		if (shape === 'vm') {
			await machines.ready
			const labels = machines.machineLabels()
			if (!labels) throw new RpcError('PRECONDITION_FAILED', 'The machine list is still loading. The check rate was not saved.')
			if (classifyTarget(id, {vmIds: labels.ids}) !== 'ok') throw new RpcError('NOT_FOUND', noPace)
			return
		}
		if (shape === 'agent') {
			const agents = await connector.roster()
			const verdict = classifyTarget(id, {agents})
			if (verdict === 'guest-agent') throw new RpcError('BAD_REQUEST', 'Set the check rate on the machine, not its connector.')
			if (verdict !== 'ok') throw new RpcError('NOT_FOUND', noPace)
			return
		}
		if (shape === 'container') {
			let rows
			try {
				rows = await containers.procedures['containers.list'].run()
			} catch {
				throw new RpcError('PRECONDITION_FAILED', 'The container list could not be read. The check rate was not saved.')
			}
			const containerIds = new Set()
			for (const row of Array.isArray(rows) ? rows : []) {
				const pid = containerPaceId(row?.name, row?.hostId)
				if (pid) containerIds.add(pid)
			}
			if (classifyTarget(id, {containerIds}) !== 'ok') throw new RpcError('NOT_FOUND', noPace)
			return
		}
		throw new RpcError('NOT_FOUND', noPace)
	}
	const procedures = {
		// ---- who's here -----------------------------------------------------------------------
		'system.version': {kind: 'query', public: true, run: () => ({version: OMARCHYD_VERSION, name: `MODC ${OMARCHYD_VERSION}`, startedAt, ...(revision ? {revision} : {})})},
		'system.discoveryInfo': {
			kind: 'query',
			public: true,
			run: async () => ({id: 'omarchy-server', device: await system.deviceName(), version: OMARCHYD_VERSION, onboarded: accounts.hasOwner()}),
		},
		'user.listAccounts': {kind: 'query', public: true, run: () => accounts.listAccounts().map((a) => ({...a, wallpaper: {id: '1'}}))},
		'user.loginNative': {kind: 'mutation', public: true, run: (input) => accounts.loginNative(input)},
		'user.refreshNativeAccess': {kind: 'mutation', public: true, run: (input) => accounts.refresh(input?.deviceToken)},
		'user.login': {
			kind: 'mutation',
			public: true,
			run: async (input, {req, res}) => {
				const {bearer, cookie, userId} = await accounts.loginBrowser(input)
				await apps.ready
				res.setHeader('set-cookie', signInCookies(req, cookie, userId))
				return bearer
			},
		},
		// The same for someone already signed in (no second password or 2FA check).
		'user.browserSession': {
			kind: 'mutation',
			run: async (_input, {req, res, auth}) => {
				const {bearer, cookie, userId} = await accounts.browserFor(auth)
				await apps.ready
				res.setHeader('set-cookie', signInCookies(req, cookie, userId))
				return bearer
			},
		},
		'user.renewToken': {kind: 'mutation', run: async (_i, {auth}) => (auth.kind === 'browser' && (await accounts.renewBrowser(auth.bearer)), 'renewed')},
		'user.logout': {kind: 'mutation', run: async (_i, {auth}) => (revokeSessionStreams(auth.sessionId), await accounts.logout(auth), true)},
		// ---- the Omarchy desktop's themes (Settings → Appearance → Omarchy) ---------------------------
		'omarchy.themes': {kind: 'query', run: () => omarchyTheme.themes()},
		'omarchy.backgrounds': {kind: 'query', run: (input) => omarchyTheme.backgrounds(input ?? {})},
		'omarchy.setTheme': {kind: 'mutation', run: (input, {auth}) => (ownerOnly(auth), themeCall(() => omarchyTheme.setTheme(String(input?.slug ?? ''))))},
		'omarchy.setBackground': {kind: 'mutation', run: (input, {auth}) => (ownerOnly(auth), themeCall(() => omarchyTheme.setBackground(String(input?.id ?? ''), input?.theme)))},
		'omarchy.installTheme': {kind: 'mutation', run: (input, {auth}) => (ownerOnly(auth), themeCall(() => omarchyTheme.installTheme(String(input?.slug ?? ''))))},
		'omarchy.removeTheme': {kind: 'mutation', run: (input, {auth}) => (ownerOnly(auth), themeCall(() => omarchyTheme.removeTheme(String(input?.slug ?? ''))))},
		// Verified plugins from the Omarchy plugin registry (see omarchy-plugins.mjs).
		'omarchy.plugins': {kind: 'query', run: (input) => themeCall(() => omarchyPlugins.list(input ?? {}))},
		// Local swarm (connector.mjs): owner only.
		...Object.fromEntries(
			['swarm.list', 'swarm.history', 'swarm.alerts', 'swarm.wake', 'swarm.pair', 'swarm.addMode.status', 'swarm.addMode.start', 'swarm.addMode.stop', 'swarm.serverInfo', 'swarm.reauthorize', 'swarm.updateConnector', 'swarm.updateAllConnectors', 'swarm.removePreview', 'swarm.remove', 'swarm.rename', 'swarm.setAbilities', 'swarm.action', 'swarm.desktopCheck', 'swarm.storage.status', 'swarm.vms.status', 'swarm.storage.disks', 'swarm.storage.pools', 'swarm.storage.importable', 'swarm.storage.unmount', 'swarm.storage.mount', 'swarm.storage.format', 'swarm.storage.createPool', 'swarm.storage.addToPool', 'swarm.storage.importPool', 'swarm.storage.forgetPool', 'swarm.storage.scrub', 'swarm.storage.setSleep', 'swarm.storage.growStatus', 'swarm.storage.growSystem', 'swarm.services.list', 'swarm.services.logs', 'swarm.services.control', 'swarm.hostLogs', 'swarm.files.list', 'swarm.files.read', 'swarm.files.write', 'swarm.files.recents', 'swarm.files.mkdir', 'swarm.files.rename', 'swarm.files.trash', 'swarm.files.copyToServer', 'swarm.files.copyFromServer'].map((name) => [
				name,
				{kind: ['swarm.list', 'swarm.history', 'swarm.alerts', 'swarm.addMode.status', 'swarm.serverInfo', 'swarm.desktopCheck', 'swarm.storage.status', 'swarm.vms.status', 'swarm.storage.disks', 'swarm.storage.pools', 'swarm.storage.importable', 'swarm.storage.growStatus', 'swarm.services.list', 'swarm.services.logs', 'swarm.hostLogs', 'swarm.processes', 'swarm.files.list', 'swarm.files.read', 'swarm.files.recents', 'swarm.removePreview'].includes(name) ? 'query' : 'mutation', run: (input, {auth}) => (ownerOnly(auth, 'manage the local swarm'), connector.procedures[name].run(input))},
			]),
		),
		'omarchy.installPlugin': {kind: 'mutation', run: (input, {auth}) => (ownerOnly(auth, 'install Omarchy plugins'), themeCall(() => omarchyPlugins.install(input)))},
		'omarchy.removePlugin': {kind: 'mutation', run: (input, {auth}) => (ownerOnly(auth, 'remove Omarchy plugins'), themeCall(() => omarchyPlugins.remove(input)))},
		'omarchy.openPlugin': {kind: 'mutation', run: (input, {auth}) => (ownerOnly(auth, 'open Omarchy plugins'), themeCall(() => omarchyPlugins.open(input)))},
		'omarchy.updatePlugins': {kind: 'mutation', run: (input, {auth}) => (ownerOnly(auth, 'update Omarchy plugins'), themeCall(() => omarchyPlugins.updateAll()))},
		'user.get': {kind: 'query', run: (_i, {auth}) => ({...accounts.getUser(auth.userId), wallpaper: {id: '1'}, sambaUsername: os.userInfo().username})},
		'user.set': {kind: 'mutation', run: async (input, {auth}) => (await accounts.updateUser(auth.userId, input), true)},
		'user.changePassword': {kind: 'mutation', run: async (input, {auth}) => (await accounts.setPassword(auth.userId, input ?? {}), true)},
		'user.getHttpApiToken': {kind: 'query', run: (_i, {auth}) => accounts.issueUrlToken(auth)},
		'user.createWebSocketTicket': {
			kind: 'mutation',
			run: (input, {auth}) => {
				if (input?.target !== 'machines' && input?.target !== 'terminal' && input?.target !== 'hyprland') throw new RpcError('BAD_REQUEST', 'Unknown target')
				if (input.target === 'hyprland' && factoryResetInProgress) {
					throw new RpcError('CONFLICT', 'Factory reset is in progress')
				}
				const now = Date.now()
				for (const [t, v] of tickets) if (v.expires < now) tickets.delete(t)
				const ticket = randomBytes(24).toString('base64url')
				tickets.set(ticket, {userId: auth.userId, sessionId: auth.sessionId ?? null, role: accounts.getUser(auth.userId)?.role, target: input.target, expires: now + 30_000})
				return ticket
			},
		},

		// ---- system ---------------------------------------------------------------------------
		// Starting after a restart with nobody signed in (headless servers): systemd's "linger".
		'system.bootStart': {
			kind: 'query',
			run: async (_i, {auth}) => {
				ownerOnly(auth)
				const [startsAtBoot, diskLock] = await Promise.all([bootStart.state(), bootStart.diskLock().catch(() => null)])
				return {startsAtBoot, diskLock}
			},
		},
		'system.enableBootStart': {
			kind: 'mutation',
			run: async (_i, {auth}) => {
				ownerOnly(auth)
				if (await bootStart.enable()) return {startsAtBoot: true}
				throw new RpcError('PRECONDITION_FAILED', `This server can’t turn that on by itself here. On the server, run: sudo loginctl enable-linger ${os.userInfo().username}`)
			},
		},
		'system.stats': {kind: 'query', run: () => sampler.get()},
		'system.history': {
			kind: 'query',
			run: (input) => {
				const range = input?.range === '24h' || input?.range === '7d' ? input.range : '1h'
				if (range === '1h') return {range, points: sampler.history('1h')}
				// The day and the week are kept every minute, looked at or not. For the first minutes after
				// it starts keeping them, the day is what the live sampler has.
				const kept = dayHistory.points(range)
				return {range, points: range === '24h' && kept.length < 2 ? sampler.history('24h') : kept}
			},
		},
		'system.uptime': {kind: 'query', run: async () => (await sampler.get()).uptime},
		'system.cpuUsage': {kind: 'query', run: async () => (await sampler.get()).cpu},
		'system.memoryUsage': {kind: 'query', run: async () => (await sampler.get()).memory},
		'system.diskUsage': {kind: 'query', run: async () => (await sampler.get()).disk},
		'system.cpuTemperature': {kind: 'query', run: async () => (await sampler.get()).temp},
		'system.gpuUsage': {kind: 'query', run: async () => (await sampler.get()).gpu},
		'system.batteryUsage': {kind: 'query', run: async () => (await sampler.get()).battery},
		'system.cpuPower': {kind: 'query', run: async () => (await sampler.get()).cpuPower ?? {watts: null}},
		'system.networkUsage': {kind: 'query', run: async () => (await sampler.get()).net ?? {rx: null, tx: null}},
		'system.getHostname': {kind: 'query', run: () => settings.hostname},
		'system.getIpAddresses': {kind: 'query', run: () => system.ipAddresses()},
		'system.device': {kind: 'query', run: async () => ({device: await system.deviceName(), os: release.pretty})},
		'system.osInfo': {kind: 'query', run: () => osInfo.get()},
		// This server's restart, failed-service and listening-port readings. Owner only, like a joined computer's.
		'system.posture': {kind: 'query', run: (_input, {auth}) => (ownerOnly(auth, 'see this server’s security readings'), posture.get())},
		'system.updateReady': {kind: 'query', run: (_input, {auth}) => (ownerOnly(auth, 'see whether this server is ready to update'), updateReady())},
		// Any signed-in account reads the pace. Only the owner changes it. The server enforces it.
		'system.pollPace': {kind: 'query', run: () => pace.snapshot()},
		// Any signed-in account reads the tab order. Only the owner changes it. It is one list for the whole server.
		'system.machineTabs': {kind: 'query', run: () => machineTabs.snapshot()},
		// Any signed-in account reads the Desktop keyboard layout, for phone typing. Only the owner changes it.
		'system.keyboardLayout': {kind: 'query', run: () => keyboard.snapshot()},
		'system.keyboardLayouts': {kind: 'query', run: () => keyboard.layouts()},
		'system.setKeyboardLayout': {
			kind: 'mutation',
			run: (input, {auth}) => {
				ownerOnly(auth, 'change the Desktop keyboard layout')
				return keyboard.set(input?.layout)
			},
		},
		'system.setMachineTabs': {
			kind: 'mutation',
			run: (input, {auth}) => {
				ownerOnly(auth, 'change the order of machine tabs')
				if (!input || !('order' in input)) throw new RpcError('BAD_REQUEST', 'Choose each machine tab once.')
				return machineTabs.set(input.order)
			},
		},
		'system.setPollPace': {
			kind: 'mutation',
			run: async (input, {auth}) => {
				ownerOnly(auth, 'change how often machines are checked')
				const id = input?.id
				if (id == null || id === '') return pace.setSystem(input?.level)
				if (!paceIdShape(id)) throw new RpcError('NOT_FOUND', noPace)
				if (input?.clear === true) return pace.clear(id)
				await assertPaceTarget(id)
				return pace.setOverride(id, {level: input?.level, when: input?.when})
			},
		},

		// ---- Settings: power, logs, device name, two-factor, sessions, reset ----------------------
		'system.restart': {kind: 'mutation', run: async (input, {auth}) => (ownerOnly(auth, 'restart the server'), await bootGuard(input, 'restart'), power('reboot'))},
		'system.shutdown': {kind: 'mutation', run: async (input, {auth}) => (ownerOnly(auth, 'shut down the server'), await bootGuard(input, 'shutdown'), power('poweroff'))},
		'system.logs': {
			kind: 'query',
			run: async (input, {auth}) => {
				ownerOnly(auth, 'read the logs')
				const lines = Math.max(50, Math.min(5000, Number(input?.lines) || 1000))
				const args =
					input?.type === 'system'
						? ['-n', String(lines), '--no-pager', '-o', 'short-iso']
						: ['--user', '-u', 'omarchyd.service', '-u', 'omarchy-server-web.service', '-u', 'omarchy-server-desktop.service', '-n', String(lines), '--no-pager', '-o', 'short-iso']
				const r = await sh('journalctl', args, 20_000)
				const text = r.out || r.err || 'No log lines.'
				const max = Math.max(10_000, Math.min(1_000_000, Number(input?.maxOutputBytes) || 400_000))
				return text.length > max ? text.slice(-max) : text
			},
		},
		// What's using this server's memory and processor, by program, and closing one of yours.
		// How machines look here (a name and an icon of your own), and this server's icon in the browser.
		'looks.list': {kind: 'query', run: async () => looks.list()},
		'looks.set': {
			kind: 'mutation',
			run: async (input, {auth}) => {
				ownerOnly(auth, 'change how a machine looks')
				const kind = String(input?.kind ?? '')
				if (!LOOK_KINDS.has(kind)) throw new RpcError('BAD_REQUEST', 'Nothing to change')
				try {
					return await looks.set(kind, String(input?.id ?? ''), input)
				} catch (e) {
					throw new RpcError('BAD_REQUEST', e.message)
				}
			},
		},
		// Network boot: computers on this network start from a menu of images (omarchyd/netboot.mjs).
		'netboot.status': {kind: 'query', run: async (_input, {auth}) => (ownerOnly(auth, 'see network boot'), netboot.status())},
		'netboot.turnOn': {kind: 'mutation', run: async (input, {auth}) => (ownerOnly(auth, 'turn on network boot'), netboot.turnOn({allowPorts: input?.allowPorts === true}))},
		'netboot.turnOff': {kind: 'mutation', run: async (_input, {auth}) => (ownerOnly(auth, 'turn off network boot'), netboot.turnOff())},
		'netboot.settings': {kind: 'mutation', run: async (input, {auth}) => (ownerOnly(auth, 'change network boot'), netboot.settings(input ?? {}))},
		'netboot.setMachine': {kind: 'mutation', run: async (input, {auth}) => (ownerOnly(auth, 'change network boot'), netboot.setMachine(input ?? {}))},
		'netboot.forgetMachine': {kind: 'mutation', run: async (input, {auth}) => (ownerOnly(auth, 'change network boot'), netboot.forgetMachine(input ?? {}))},
		'netboot.wake': {kind: 'mutation', run: async (input, {auth}) => (ownerOnly(auth, 'wake a computer'), netboot.wake(input ?? {}))},
		'netboot.images': {kind: 'query', run: async (_input, {auth}) => (ownerOnly(auth, 'see network boot images'), netbootImages.status())},
		'netboot.publish': {kind: 'mutation', run: async (input, {auth}) => (ownerOnly(auth, 'publish an image'), netbootImages.publish(input ?? {}))},
		'netboot.renameImage': {kind: 'mutation', run: async (input, {auth}) => (ownerOnly(auth, 'rename an image'), netbootImages.rename(input ?? {}))},
		'netboot.removeImage': {kind: 'mutation', run: async (input, {auth}) => (ownerOnly(auth, 'delete an image'), netbootImages.remove(input ?? {}))},
		'netboot.resetDisk': {kind: 'mutation', run: async (input, {auth}) => (ownerOnly(auth, 'reset a computer’s disk'), netbootImages.resetDisk(input ?? {}))},
		'netboot.saveDisk': {kind: 'mutation', run: async (input, {auth}) => (ownerOnly(auth, 'save a computer as a machine'), netbootImages.saveDisk(input ?? {}))},
		'netboot.clearKept': {kind: 'mutation', run: async (_input, {auth}) => (ownerOnly(auth, 'clear kept downloads'), netbootImages.clearKept())},
		'branding.icon': {kind: 'query', run: async () => ({version: await looks.icon()})},
		'branding.setIcon': {
			kind: 'mutation',
			run: async (input, {auth}) => {
				ownerOnly(auth, 'change this server’s icon')
				try {
					return {version: await looks.setIcon(input?.reset === true ? null : input?.sizes)}
				} catch (e) {
					throw new RpcError('BAD_REQUEST', e.message)
				}
			},
		},
		'system.processes': {kind: 'query', run: async (_input, {auth}) => (ownerOnly(auth, 'see what’s running'), readProcesses())},
		'system.endProcesses': {
			kind: 'mutation',
			run: async (input, {auth}) => {
				ownerOnly(auth, 'close a program')
				try {
					return await endProcesses({name: input?.name, pids: input?.pids, force: input?.force === true})
				} catch (e) {
					throw new RpcError('BAD_REQUEST', e.message)
				}
			},
		},
		'system.services.list': {kind: 'query', run: async (_input, {auth}) => (ownerOnly(auth, 'see services'), listHostServices())},
		'system.services.logs': {
			kind: 'query',
			run: async (input, {auth}) => {
				ownerOnly(auth, 'read a service log')
				try {
					return await hostServiceLogs(input)
				} catch (e) {
					throw new RpcError('BAD_REQUEST', e.message)
				}
			},
		},
		'system.services.control': {
			kind: 'mutation',
			run: async (input, {auth}) => {
				ownerOnly(auth, 'change a service')
				try {
					return await controlHostService(input)
				} catch (e) {
					throw new RpcError('BAD_REQUEST', e.message)
				}
			},
		},
		'kubernetes.status': {kind: 'query', run: async (_input, {auth}) => (ownerOnly(auth, 'see the Kubernetes cluster'), kubernetes.status())},
		'kubernetes.cluster': {kind: 'query', run: async (_input, {auth}) => (ownerOnly(auth, 'see the Kubernetes cluster'), kubernetes.cluster())},
		'system.setHostname': {
			kind: 'mutation',
			run: async (input, {auth}) => {
				ownerOnly(auth, 'change the device name')
				const name = String(input?.hostname ?? '').trim().toLowerCase()
				await storage.helper('hostname', [name])
				settings.hostname = name
				return true
			},
		},
		'user.is2faEnabled': {kind: 'query', run: (_i, {auth}) => accounts.is2faEnabled(auth.userId)},
		'user.generateTotpUri': {kind: 'query', run: (_i, {auth}) => accounts.totpUri(auth.userId)},
		'user.enable2fa': {kind: 'mutation', run: async (input, {auth}) => (await accounts.enable2fa(auth.userId, input ?? {}), true)},
		'user.disable2fa': {kind: 'mutation', run: async (input, {auth}) => (await accounts.disable2fa(auth.userId, input ?? {}), true)},
		// A fresh app pass for this person, for a device whose pass is getting old (passes last 30 days).
		'user.appPass': {kind: 'mutation', run: async (_i, {auth, req}) => apps.sessionCookie(apps.issueSession(auth.userId), req)},
		// A fresh app pass for this person, ending the ones their other devices hold.
		'user.revokeAppPasses': {kind: 'mutation', run: async (_i, {auth, req}) => apps.sessionCookie(await apps.revokePasses(auth.userId), req)},
		'system.factoryReset': {
			kind: 'mutation',
			run: async (input, {auth}) => {
				ownerOnly(auth, 'reset this server')
				await accounts.confirmPassword(auth.userId, input?.password)
				if (factoryResetInProgress) {
					throw new RpcError('CONFLICT', 'Factory reset is already in progress')
				}
				factoryResetInProgress = true
				revokeAllHyprStreams()
				// Answer first; the reset carries on by itself. The next owner must not inherit
				// assistant keys and chats, swarm computers, backup secrets or network shares.
				setTimeout(async () => {
					try {
						const appsLeft = await apps.uninstallAll().catch((e) => console.error('[omarchyd] reset apps', e.message))
						const machinesLeft = await machines.uninstallAll().catch((e) => console.error('[omarchyd] reset machines', e.message))
						// undefined is not a count: machines.uninstallAll returns undefined today.
						const appsRemain = typeof appsLeft === 'number' && appsLeft !== 0
						const machinesRemain = typeof machinesLeft === 'number' && machinesLeft !== 0
						if (appsRemain) console.error(`[omarchyd] ${appsLeft} ${appsLeft === 1 ? 'app remains' : 'apps remain'}`)
						if (machinesRemain) console.error(`[omarchyd] ${machinesLeft} ${machinesLeft === 1 ? 'machine remains' : 'machines remain'}`)
						await assistant.keys.reset().catch((e) => console.error('[omarchyd] reset assistant', e.message))
						// The next owner must not inherit this server's myowndatacenter.com device key.
						await connect.reset().catch(() => console.error('[omarchyd] reset MODC Connect'))
						await assistant.conversations.reset().catch((e) => console.error('[omarchyd] reset assistant', e.message))
						// A clip can be a password or a key. Drop every book even when an app or a machine stays.
						await clips?.resetAll().catch((e) => console.error('[omarchyd] reset clips', e.message))
						await toasts?.resetAll().catch((e) => console.error('[omarchyd] reset toasts', e.message))
						await transfers?.resetAll().catch((e) => console.error('[omarchyd] reset transfers', e.message))
						const agents = await connector.procedures['swarm.list'].run().catch((e) => {
							console.error('[omarchyd] reset swarm', e.message)
							return []
						})
						for (const agent of agents) await connector.procedures['swarm.remove'].run({id: agent.id}).catch((e) => console.error('[omarchyd] reset swarm', e.message))
						await backups.clearSettings().catch((e) => console.error('[omarchyd] reset backups', e.message))
						await storage.clearShares().catch((e) => console.error('[omarchyd] reset shares', e.message))
						await oidc.reset().catch((e) => console.error('[omarchyd] reset oidc', e.message))
						let profilesResetOk = true
						await hyprland.resetProfiles().catch((e) => {
							profilesResetOk = false
							console.error('[omarchyd] reset hyprland profiles', e.message)
						})
						revokeAllHyprStreams()
						if (appsRemain || machinesRemain || !profilesResetOk) return
						await accounts.reset()
						revokeAllHyprStreams()
						console.log('[omarchyd] factory reset done')
					} finally {
						factoryResetInProgress = false
					}
				}, 500)
				return true
			},
		},
		'wifi.supported': {kind: 'query', run: () => wifi.supported()},
		'wifi.connect': {kind: 'mutation', run: (input, {auth}) => (ownerOnly(auth, 'change Wi-Fi'), wifi.connect(input))},
		'wifi.disconnect': {kind: 'mutation', run: (_i, {auth}) => (ownerOnly(auth, 'change Wi-Fi'), wifi.disconnect())},

		// ---- not built yet: answer empty so the web app shows empty states, not errors ----------
		// The bell: an update waiting (until it's installed or you dismiss that version).
		// The Terminal screen's tabs: each is its own shell that keeps running when you leave it.
		'terminal.tabs': {
			kind: 'query',
			run: async (input, {auth}) => (ownerOnly(auth, 'use the terminal'), {tabs: await tabsFor(auth, input)}),
		},
		'terminal.closeTab': {
			kind: 'mutation',
			run: async (input, {auth}) => {
				ownerOnly(auth, 'use the terminal')
				const tab = String(input?.tab ?? '')
				if (tab !== 'main' && !TAB_NAME.test(tab)) throw new RpcError('BAD_REQUEST', 'That isn’t a terminal tab')
				return {tabs: await closeTabFor(auth, input, tab)}
			},
		},
		'system.desktopShare': {
			kind: 'mutation',
			run: async (_input, {auth}) => {
				ownerOnly(auth, 'open this server’s desktop')
				// Right after a sign-in the desktop takes a few seconds to come up.
				for (let i = 0; ; i++) {
					try {
						return await desktopShare()
					} catch (e) {
						if (i >= 5 || !/DESKTOP_SIGNED_OUT/.test(e.message) || !recentSignIn()) throw e
						await new Promise((r) => setTimeout(r, 2000))
					}
				}
			},
		},
		// The system drive got bigger: grow the partition, encryption and filesystem into the space
		// (helper verb grow-system). The disk password, if any, only passes through to cryptsetup.
		'storage.growSystem': {
			kind: 'mutation',
			run: async (input, {auth}) => {
				ownerOnly(auth, 'change the system drive')
				const pw = typeof input?.password === 'string' ? input.password : ''
				if (pw.length > 512 || /[\r\n]/.test(pw)) throw new RpcError('BAD_REQUEST', 'Bad password')
				try {
					return JSON.parse(await storage.helper('grow-system', [], pw ? `${pw}\n` : ''))
				} catch (e) {
					if (/Unknown action/.test(e.message)) throw new RpcError('PRECONDITION_FAILED', 'Run the installer again once to add this (its storage helper changed).')
					// "NEEDS_PASSWORD: …" tells the web app to ask for the disk password.
					throw new RpcError('PRECONDITION_FAILED', e.message)
				} finally {
					system.forgetDrive()
				}
			},
		},
		'system.security': {
			kind: 'query',
			run: async () => ({
				...(await authorityInfo(tlsDir)),
				alwaysHttps: (await readPolicy(tlsDir)).alwaysHttps,
				lockAfterRemote: security.lockAfterRemote !== false,
			}),
		},
		// Who may reach this server. The helper arms a 60s undo before it changes a rule.
		'system.firewallReach': {
			kind: 'query',
			run: async (_input, {auth}) => {
				ownerOnly(auth, 'see who can reach this server')
				try {
					return JSON.parse(await storage.helper('firewall-status', [String(webPort)]))
				} catch {
					return {mode: 'unknown', waiting: false, until: null, available: false}
				}
			},
		},
		'system.setFirewallReach': {
			kind: 'mutation',
			run: async (input, {auth}) => {
				ownerOnly(auth, 'change who can reach this server')
				const mode = input?.mode
				if (mode !== 'private' && mode !== 'public') throw new RpcError('BAD_REQUEST', 'Choose home network or any address.')
				try {
					const text = await storage.helper('firewall-reach', [mode, String(webPort)])
					const until = Number(String(text).split(' ')[1])
					return {waiting: 60, until: Number.isFinite(until) ? until : Date.now() + 60_000}
				} catch (error) {
					if (/Unknown action/.test(error.message)) throw new RpcError('PRECONDITION_FAILED', 'Run the installer again once to add this (its storage helper changed).')
					throw new RpcError('PRECONDITION_FAILED', error.message)
				}
			},
		},
		'system.undoFirewall': {
			kind: 'mutation',
			run: async (_input, {auth}) => {
				ownerOnly(auth, 'change who can reach this server')
				try {
					await storage.helper('firewall-undo', [])
					return true
				} catch (error) {
					throw new RpcError('PRECONDITION_FAILED', error.message)
				}
			},
		},
		'system.keepFirewall': {
			kind: 'mutation',
			run: async (_input, {auth}) => {
				ownerOnly(auth, 'change who can reach this server')
				try {
					await storage.helper('firewall-keep', [])
					return true
				} catch (error) {
					throw new RpcError('PRECONDITION_FAILED', error.message)
				}
			},
		},
		'nix.cache': {kind: 'query', run: () => readNixCache(dataDir)},
		'nix.setCache': {
			kind: 'mutation',
			run: async (input, {auth}) => {
				ownerOnly(auth, 'change the Nix binary cache')
				const state = await writeNixCache(dataDir, input ?? {})
				const configsRoot = join(dataDir, 'nixos-configs')
				try {
					for (const entryId of await readdir(configsRoot)) {
						await writeCacheFragment(dataDir, entryId, state)
					}
				} catch (e) {
					if (e?.code !== 'ENOENT') throw e
				}
				const cacheConf = nixCacheConfText(state)
				// Push the fragment onto NixOS guests that keep their share on another computer.
				try {
					const agents = await connector.list()
					for (const agent of agents) {
						if (!agent?.online || !agent.allowed?.containers || !agent.on?.containers) continue
						let rows = []
						try {
							const out = await connector.call(agent.id, 'lxc-list', {}, 30_000)
							rows = typeof out === 'string' ? JSON.parse(out) : out
						} catch {
							continue
						}
						if (!Array.isArray(rows)) continue
						for (const c of rows) {
							if (!c || c.type !== 'container') continue
							const cfg = c.config ?? {}
							const nixos = cfg['user.modc.nixos'] === true || cfg['user.modc.nixos'] === 'true' || isNixosOs(cfg['image.os'])
							if (!nixos || !c.name) continue
							try {
								await connector.call(agent.id, 'lxc-write-config', {name: c.name, cacheConf}, 60_000)
							} catch (e) {
								console.error('[omarchyd] nix.setCache remote container', agent.id, c.name, e?.message ?? e)
							}
						}
					}
				} catch (e) {
					console.error('[omarchyd] nix.setCache remote containers', e?.message ?? e)
				}
				try {
					const listed = await machines.procedures['machines.list'].run()
					for (const m of listed) {
						if (!m?.nixos || !m.hostId || m.hostId === 'server') continue
						try {
							await connector.call(m.hostId, 'vm-write-nixos-config', {guestId: m.id, cacheConf}, 60_000)
						} catch (e) {
							console.error('[omarchyd] nix.setCache remote VM', m.hostId, m.id, e?.message ?? e)
						}
					}
				} catch (e) {
					console.error('[omarchyd] nix.setCache remote VMs', e?.message ?? e)
				}
				return state
			},
		},
		'system.setSecurity': {
			kind: 'mutation',
			run: async (input, {auth}) => {
				ownerOnly(auth, 'change security settings')
				if (typeof input?.alwaysHttps === 'boolean') {
					await writePolicy(tlsDir, {alwaysHttps: input.alwaysHttps})
					httpsPolicy = input.alwaysHttps
					await secure.refresh?.()
				}
				if (typeof input?.lockAfterRemote === 'boolean') {
					const next = {...security, lockAfterRemote: input.lockAfterRemote}
					await writeAtomic(securityFile, JSON.stringify(next), {mode: 0o600})
					security = next
				}
				return true
			},
		},
		// A new, restricted certificate authority (see tls.mjs). Devices need the new certificate.
		'system.replaceCertificate': {
			kind: 'mutation',
			run: async (_i, {auth}) => {
				ownerOnly(auth, 'replace the certificate')
				await rotateAuthority({dir: tlsDir})
				await secure.refresh?.()
				return authorityInfo(tlsDir)
			},
		},
		// Sign the owner in to the Omarchy desktop when it's at its sign-in screen or locked out.
		'system.desktopSignIn': {
			kind: 'mutation',
			run: async (input, {auth}) => {
				ownerOnly(auth)
				await accounts.confirmPassword(auth.userId, input?.password)
				const r = await storage.helper('desktop-sign-in')
				markRemoteSignIn()
				hyprland.notifyUnlocked?.().catch(() => {})
				return {result: r}
			},
		},
		'notifications.get': {
			kind: 'query',
			run: async () => {
				const v = updater.updateWaiting()
				const dismissed = await readFile(join(dataDir, 'dismissed-update'), 'utf8').catch(() => '')
				const notes = v && dismissed.trim() !== v ? ['update-available'] : []
				const guests = await machines.offlineBackupNotes().catch(() => [])
				const boxes = await containers.offlineBackupNotes().catch(() => [])
				for (const row of guests) notes.push(`backup-dest-offline:guest:${row.id}`)
				for (const row of boxes) notes.push(`backup-dest-offline:container:${row.hostId}:${row.name}`)
				const orphanGuests = await machines.orphanedBackupNotes().catch(() => [])
				const orphanBoxes = await containers.orphanedBackupNotes().catch(() => [])
				for (const row of orphanGuests) notes.push(`orphaned-backup:guest:${row.id}`)
				for (const row of orphanBoxes) notes.push(`orphaned-backup:container:${row.name}`)
				const hashGuests = await machines.hashMismatchNotes().catch(() => [])
				const hashBoxes = await containers.hashMismatchNotes().catch(() => [])
				for (const row of hashGuests) notes.push(row.host && row.host !== 'server' ? `backup-hash:guest:${row.host}:${row.id}` : `backup-hash:guest:${row.id}`)
				for (const row of hashBoxes) notes.push(row.host && row.host !== 'server' ? `backup-hash:container:${row.host}:${row.file}` : `backup-hash:container:${row.file}`)
				return notes
			},
		},
		'notifications.clear': {
			kind: 'mutation',
			run: async (input) => {
				if (typeof input === 'string' && (input.startsWith('backup-dest-offline:') || input.startsWith('orphaned-backup:') || input.startsWith('backup-hash:'))) return true
				const v = updater.updateWaiting()
				if (input === 'update-available' && v) await writeFile(join(dataDir, 'dismissed-update'), v, {mode: 0o600})
				return true
			},
		},
		'wifi.connected': {kind: 'query', run: () => wifi.connected()},
		'wifi.networks': {kind: 'query', run: () => wifi.networks()},

		...files.procedures,
		...Object.fromEntries(
			Object.entries(storage.procedures).map(([name, p]) =>
				['files.shares', 'files.sharePassword', 'files.shareOptions', 'files.addShare', 'files.updateShare', 'files.removeShare', 'files.setSharePassword'].includes(name)
					? [name, {kind: p.kind, run: (input, {auth}) => (ownerOnly(auth, 'manage network shares'), p.run(input))}]
					: ['storage.createPool', 'storage.addToPool', 'storage.importPool', 'storage.forgetPool', 'storage.scrub', 'storage.setSleep', 'storage.format', 'storage.unmount', 'storage.mount'].includes(name)
						? [name, {kind: p.kind, run: (input, {auth}) => (ownerOnly(auth, 'change storage'), p.run(input))}]
						: [name, p],
			),
		),
		...Object.fromEntries(
			Object.entries(containers.procedures).map(([name, p]) =>
				name === 'containers.list' || name === 'containers.status'
					? [name, p]
					: [name, {kind: p.kind, run: (input, ctx) => (ownerOnly(ctx.auth, 'manage containers'), p.run(input, ctx))}],
			),
		),
		...Object.fromEntries(
			Object.entries(machines.procedures).map(([name, p]) =>
				['machines.localDiskImages', 'machines.inspectDiskImage', 'machines.importDiskImage'].includes(name)
					? [name, {kind: p.kind, run: (input, ctx) => (ownerOnly(ctx.auth, 'import disk images'), p.run(input, ctx))}]
					: name === 'machines.installConnector'
					? [name, {kind: p.kind, run: (input, {auth}) => (ownerOnly(auth, 'install a guest connector'), p.run(input))}]
					: name === 'machines.downloadIso' || name === 'machines.isoDownloads'
						? [name, {kind: p.kind, run: (input, {auth}) => (ownerOnly(auth, 'download ISOs to this server'), p.run(input))}]
						: name === 'machines.nixosConfig' || name === 'machines.setNixosConfig' || name === 'machines.applyNixosConfig'
							? [name, {kind: p.kind, run: (input, ctx) => (ownerOnly(ctx.auth, 'manage a NixOS configuration'), p.run(input, ctx))}]
							: name === 'machines.create'
								? [name, {kind: p.kind, run: (input, ctx) => (input?.nixosConfig ? ownerOnly(ctx.auth, 'manage a NixOS configuration') : null, p.run(input, ctx))}]
								: [name, p],
			).map(askedBy),
		),
		...Object.fromEntries(
			Object.entries(apps.procedures).map(([name, p]) =>
				name === 'appStore.addRepository' || name === 'appStore.removeRepository'
					? [name, {kind: p.kind, run: (input, {auth}) => (ownerOnly(auth, 'change app stores'), p.run(input))}]
					: name === 'apps.setPorts'
						? [name, {kind: p.kind, run: (input, {auth}) => (ownerOnly(auth, 'change an app’s ports'), p.run(input))}]
					: name === 'apps.setExpose'
						? [name, {kind: p.kind, run: (input, {auth}) => (ownerOnly(auth, 'change who can reach an app'), p.run(input))}]
					: name === 'apps.oidcStatus' || name === 'apps.setOidc'
						? [name, {kind: p.kind, run: (input, {auth}) => (ownerOnly(auth, 'manage single sign-on'), p.run(input))}]
						: name === 'apps.install'
							? [
									name,
									{
										kind: p.kind,
										run: (input, ctx) => {
											// This server’s own install stays as open as it is today. Another machine or OIDC wiring is owner-only.
											if (installTargetId(input?.target)) ownerOnly(ctx.auth, 'install an app on another computer')
											if (input?.oidc || input?.oidcIssuerUrl) ownerOnly(ctx.auth, 'manage single sign-on')
											return p.run(input, ctx)
										},
									},
								]
							: name === 'apps.installReview'
								? [
										name,
										{
											kind: p.kind,
											run: async (input, ctx) => {
												const res = await p.run(input, ctx)
												if (accounts.getUser(ctx.auth?.userId)?.role === 'member' && res?.oidc) {
													const {oidc: _drop, ...rest} = res
													return rest
												}
												return res
											},
										},
									]
								: name === 'apps.move' || name === 'apps.movePreview' || name === 'apps.moveCancel'
									? [name, {kind: p.kind, run: (input, ctx) => (ownerOnly(ctx.auth, 'move an app to another computer'), p.run(input, ctx))}]
									: [name, p],
			),
		),
		...Object.fromEntries(
			Object.entries(usb.procedures).map(([name, p]) =>
				name === 'usb.list' ? [name, p] : [name, {kind: p.kind, run: (input, {auth}) => (ownerOnly(auth, 'attach USB devices'), p.run(input))}],
			),
		),
		...Object.fromEntries(Object.entries(backups.procedures).map(([name, p]) => [name, {kind: p.kind, run: (input, {auth}) => (ownerOnly(auth, 'manage backups'), p.run(input))}])),
		...Object.fromEntries(Object.entries(unraid.procedures).map(([name, p]) => [name, {kind: p.kind, run: (input, {auth}) => (ownerOnly(auth, 'move from Unraid'), p.run(input))}])),
		...Object.fromEntries(Object.entries(tailscale.procedures).map(([name, p]) => [name, {kind: p.kind, run: (input, {auth}) => (ownerOnly(auth, 'manage Tailscale'), p.run(input))}])),
		...Object.fromEntries(Object.entries(connect.procedures).map(([name, p]) => [name, {kind: p.kind, run: (input, {auth}) => (ownerOnly(auth, 'manage MODC Connect'), p.run(input))}])),
		...Object.fromEntries(
			Object.entries(oidc.procedures).map(([name, p]) => [
				name,
				{
					kind: p.kind,
					run: async (input, {auth}) => {
						ownerOnly(auth, 'manage single sign-on')
						const res = await p.run(input)
						if (name === 'oidc.setConfig') await apps.resyncOidcClients?.().catch(() => {})
						return res
					},
				},
			]),
		),
		...Object.fromEntries(
			Object.entries(updater.procedures).map(([name, p]) =>
				name === 'system.update' || name === 'system.setReleaseChannel' ? [name, {kind: p.kind, run: (input, {auth}) => (ownerOnly(auth, 'update this server'), p.run(input))}] : [name, p],
			),
		),
		// Running the installer needs sudo on the server: only the owner is asked.
		'system.installerStatus': {
			kind: 'query',
			run: (input, {auth}) => (accounts.getUser(auth?.userId)?.role !== 'owner' ? {needed: false, reasons: []} : updater.procedures['system.installerStatus'].run(input)),
		},
		'apps.getTorEnabled': {kind: 'query', run: () => false},
	}
	const assistant = createAssistant({
		dataDir,
		accounts,
		fetchImpl: assistantOptions.fetchImpl,
		chatgptOptions: assistantOptions.chatgpt ?? {},
		mcpTargets: () => apps.mcpTargets(),
		containerNames: () => containers.containerNames(),
		runProcedure: (name, input, auth) => {
			const p = procedures[name]
			if (!p) throw new RpcError('NOT_FOUND', 'Unknown tool')
			return p.run(input, {auth})
		},
	})
	Object.assign(procedures, assistant.procedures)
	// Hermes Agent, for people who already run it: chat through it, and let it look after this server.
	// Its write tools become Approve cards on the assistant's conversation store; they do not run here.
	const hermes = createHermes({
		dataDir,
		home,
		omarchydPort: port,
		keys: assistant.keys,
		conversations: assistant.conversations,
		accounts,
		fetchImpl: assistantOptions.fetchImpl,
		sh: (cmd, args, timeout) => sh(cmd, args, timeout),
		log: (m) => console.log(m),
		runProcedure: (name, input, auth) => {
			const p = procedures[name]
			if (!p) throw new RpcError('NOT_FOUND', 'Unknown tool')
			return p.run(input, {auth})
		},
	})
	Object.assign(procedures, hermes.procedures)

	const omarchyTheme = createOmarchyTheme({home, ...themeOptions})
	const omarchyPlugins = createOmarchyPlugins({home, theme: omarchyTheme, stateFile: join(dataDir, 'omarchy-plugins.json'), ...pluginOptions})
	// Local swarm: other Linux computers joined through the connector (see connector.mjs).
	const fullDisks = createFullDisks({dataDir})
	connector = createConnector({dataDir, tlsDir, connectorDir: join(appDir, 'connector'), plugins: omarchyPlugins, files, source: () => updater.source(), webPort, onOnline: (id) => machines.bootRemote(id), pace, onJoined: (id, look) => looks.set('computer', id, look).catch(() => {}), fullDisks, machines, containers})
	const alertRelay = createAlertRelay({dataDir, alerts: () => connector.getAlerts(), serverName: () => settings.hostname})
	for (const [name, p] of Object.entries(alertRelay.procedures)) procedures[name] = {kind: p.kind, run: (input, {auth}) => (ownerOnly(auth, p.kind === 'query' ? 'see where alerts go' : 'change where alerts go'), p.run(input))}
	alertRelay.start(60_000)
	const clipboardWrite = {
		async run(text) {
			throw new RpcError('PRECONDITION_FAILED', 'This server can’t take clipboard text right now')
		},
	}
	clips = createClips({
		dataDir,
		files,
		fleet: connector.files,
		incus: {
			stat: (place) => containers.statFile(place),
			list: async (place) => {
				const listed = await containers.procedures['containers.files'].run({name: place.name, hostId: place.hostId, path: place.path})
				return Array.isArray(listed?.entries) ? listed.entries : []
			},
			pull: (place, dest, recursive) => containers.pullToDisk(place, dest, recursive),
			copyOut: (place, folder) => containers.copyOutTo(place, folder),
			remove: (place) => containers.removeGuest(place),
			carry: (place, dest, opts) => containers.carry(place, dest, opts),
			pushServer: (serverPath, dest) => containers.pushServerFile(serverPath, dest),
		},
		readers: {
			writeClipboard: (text) => clipboardWrite.run(text),
			server: () => sampler.get(),
			machine: async (id) => {
				try {
					const list = await machines.procedures['machines.list'].run()
					const found = Array.isArray(list) ? list.find((m) => m.id === id) : null
					if (!found?.name) return null
					const stats = await machines.procedures['machines.stats'].run({id})
					return {name: found.name, stats}
				} catch {
					return null
				}
			},
			swarm: async (id) => {
				try {
					const list = await connector.procedures['swarm.list'].run()
					const found = Array.isArray(list) ? list.find((a) => a.id === id) : null
					if (!found?.name) return null
					return {name: found.name, stats: found.metrics}
				} catch {
					return null
				}
			},
		},
		capacity: async (id) => {
			const agents = await connector.procedures['swarm.list'].run()
			const agent = (Array.isArray(agents) ? agents : []).find((row) => row.id === id)
			const linked = agent?.containerOf
			if (!linked) return null
			const rows = await containers.procedures['containers.list'].run()
			const list = Array.isArray(rows) ? rows : []
			const host = typeof agent.containerHost === 'string' ? agent.containerHost : ''
			const matches = list.filter((item) => item.name === linked && (!host || (item.hostId || 'server') === host))
			// No recorded computer: a shared name is ambiguous, so don't report another container's disk.
			const row = host ? matches[0] : matches.length === 1 ? matches[0] : null
			const match = /^([0-9.]+)\s*(GiB|MiB|GB|MB)/i.exec(String(row?.disk ?? ''))
			if (!match) return null
			const n = Number(match[1])
			const bytes = /g/i.test(match[2]) ? Math.round(n * 1024 ** 3) : Math.round(n * 1024 ** 2)
			if (!bytes) return null
			return {name: row.name, bytes}
		},
		roleOf: (userId) => accounts.getUser(userId)?.role,
		authenticate: (req) => accounts.authenticate(req),
		urlUser: (token, req) => accounts.checkUrlToken(token, req),
	})
	Object.assign(procedures, clips.procedures)
	toasts = createToasts({dataDir})
	Object.assign(procedures, toasts.procedures)
	bindAccountNotice(
		(auth, input) => toasts.procedures['toasts.add'].run(input, {auth}),
		() => {
			const owner = accounts.listAccounts().find((account) => account.role === 'owner')
			return owner ? {userId: owner.userId, role: owner.role} : null
		},
	)
	transfers = createTransfers({
		dataDir,
		toasts,
		paste: (auth, clipId, dest, report) => clips.procedures['clips.paste'].run({id: clipId, dest, report}, {auth}),
		pack: (auth, clipId, file, report) => clips.pack(auth, clipId, file, report),
		stat: async (path) => {
			try {
				const info = await files.inspect(path)
				if (!info || info.dir) return null
				return {size: info.size}
			} catch {
				return null
			}
		},
	})
	Object.assign(procedures, transfers.procedures)
	void transfers.kick()
	forwardInstall = (target, payload) => connector.forwardAppInstall(target, payload)
	remoteApps = () => connector.remoteApps()
	callAgent = (id, name, args, timeout) => connector.call(id, name, args, timeout)
	appHost = (id) => connector.appHost(id)
	rememberRemoteApp = (target, app) => connector.rememberRemoteApp(target, app)
	forgetRemoteApp = (computerId, appId) => connector.forgetRemoteApp(computerId, appId)
	openAppRelay = (agentId, appId, port) => connector.openAppRelay(agentId, appId, port)
	noteRemoteView = (computerId, appId, viewPort) => connector.noteRemoteView(computerId, appId, viewPort)
	const transfer = createFileTransfer({
		files,
		fleet: connector.files,
		incus: {
			stat: (place) => containers.statFile(place),
			pull: (place, dest, recursive) => containers.pullToDisk(place, dest, recursive),
			carry: (place, dest, opts) => containers.carry(place, dest, opts),
		},
	})
	const crossesComputers = (input) => [input?.path, input?.toDirectory].some((p) => typeof p === 'string' && p.startsWith('::'))
	transfers.useMover(async (auth, input) => {
		if (crossesComputers(input)) ownerOnly(auth, 'move files between computers')
		return transfer.transfer(input)
	})
	transferApi = {
		begin: (input, ctx) => transfers.procedures['transfers.begin'].run(input, ctx),
		progress: (input, ctx) => transfers.procedures['transfers.progress'].run(input, ctx),
		finish: (input, ctx) => transfers.procedures['transfers.finish'].run(input, ctx),
	}
	const guestJobs = {
		begin: (auth, name) => transfers.procedures['transfers.begin'].run({kind: 'guest', name}, {auth}),
		beginBackup: (auth, name, mode) => transfers.procedures['transfers.begin'].run({kind: 'backup', name, mode}, {auth}),
		progress: (auth, id, done, total, step) => transfers.procedures['transfers.progress'].run({id, done, total, step}, {auth}),
		finish: (auth, id, ok, error) => transfers.procedures['transfers.finish'].run({id, ok, error}, {auth}),
	}
	machines.bindJobs(guestJobs)
	containers.bindJobs(guestJobs)
	apps.bindJobs(guestJobs)
	transfers.useBackupRetry(async (job) => {
		if (await machines.retryBackupTransfer(job)) return
		if (await containers.retryBackupTransfer(job)) return
		if (await backups.retryBackupTransfer?.(job)) return
		throw new Error('That backup transfer can’t be retried yet')
	})
	forgetGuests = async ({id, name, liveIds, liveNames} = {}) => {
		const chats = await assistant.conversations.scrubGuests({liveIds, liveNames}).catch((error) => {
			console.error('[omarchyd] guest chats', error?.message ?? error)
			return {names: []}
		})
		const names = Array.isArray(chats?.names) ? chats.names : []
		await clips.forgetGuestMachines?.({id, name, names, keepIds: liveIds}).catch((error) => console.error('[omarchyd] guest clips', error?.message ?? error))
		const labels = [...new Set([name, ...names].map((item) => String(item ?? '').trim()).filter(Boolean))]
		for (const label of labels) await transfers.forgetGuest?.(label).catch((error) => console.error('[omarchyd] guest transfers', error?.message ?? error))
		return {names: labels}
	}
	forgetContainers = async ({name = '', liveNames, liveVmNames, liveVmIds, only = false} = {}) => {
		const vmNames = liveVmNames instanceof Set ? liveVmNames : new Set()
		const vmIds = liveVmIds instanceof Set ? liveVmIds : new Set()
		const listed = liveNames instanceof Set ? liveNames : null
		const kept = new Set([...(listed ?? []), ...vmNames, ...vmIds])
		const onlyContainers = only ? new Set([String(name ?? '')].filter((item) => item && !kept.has(item))) : null
		if (only && onlyContainers.size === 0) return {names: []}
		const chats = await assistant.conversations.scrubGuests({liveNames: kept, liveContainers: listed, liveVmIds: vmIds, onlyContainers}).catch((error) => {
			console.error('[omarchyd] container chats', error?.message ?? error)
			return {containers: []}
		})
		const found = Array.isArray(chats?.containers) ? chats.containers : []
		const labels = [...new Set([...(onlyContainers ?? []), ...found].map((item) => String(item ?? '').trim()).filter((item) => item && !kept.has(item)))]
		await clips.forgetGuestContainers?.({name: only ? name : '', names: labels, keepNames: listed instanceof Set ? kept : null}).catch((error) => console.error('[omarchyd] container clips', error?.message ?? error))
		for (const label of labels) await transfers.forgetGuest?.(label).catch((error) => console.error('[omarchyd] container transfers', error?.message ?? error))
		return {names: labels}
	}
	async function fleetAddresses(_input, {auth} = {}) {
		const owner = accounts.getUser(auth?.userId)?.role === 'owner'
		const rows = await machines.procedures['machines.list'].run().catch(() => [])
		const virtualMachines = []
		for (const m of Array.isArray(rows) ? rows : []) {
			let addresses = []
			// Guest addresses come from this server's guest agent. A remote virtual machine
			// reports through its guest connector, which only the owner can read.
			const local = !m?.hostId || m.hostId === 'server'
			if (m?.state === 'running' && local) {
				const d = await machines.procedures['machines.details'].run({id: m.id}).catch(() => null)
				addresses = Array.isArray(d?.guestIps) ? d.guestIps : []
			}
			virtualMachines.push({id: m.id, name: m.name, state: m.state, hostId: m.hostId || 'server', addresses})
		}
		const listed = await containers.procedures['containers.list'].run().catch(() => [])
		const containerRows = (Array.isArray(listed) ? listed : []).map((c) => ({
			name: c.name,
			state: c.status,
			hostId: c.hostId || 'server',
			addresses: (c.addresses ?? []).map((a) => (typeof a === 'string' ? a : a?.address)),
		}))
		let computers = []
		if (owner && connector) {
			const swarm = await connector.procedures['swarm.list'].run().catch(() => [])
			computers = (Array.isArray(swarm) ? swarm : []).map((a) => ({
				id: a.id,
				name: a.name,
				online: !!a.online,
				guestOf: a.guestOf || '',
				containerOf: a.containerOf || '',
				addresses: a.info?.addresses ?? a.addresses ?? [],
			}))
		}
		return shapeFleetAddresses({
			server: {name: os.hostname(), addresses: system.ipAddresses()},
			virtualMachines,
			containers: containerRows,
			computers,
			owner,
		})
	}
	const placesStore = createPlaces({dataDir})
	const linkSpeedStore = createLinkSpeeds({dataDir})
	Object.assign(procedures, {
		'home.signIns': {
			kind: 'query',
			run: async (_input, {auth}) => {
				ownerOnly(auth, 'see who is signed in')
				const listed = await machines.procedures['machines.list'].run().catch(() => null)
				const swarm = await connector.procedures['swarm.list'].run().catch(() => null)
				if (listed == null && swarm == null) return null
				const running = Array.isArray(listed) ? listed.filter((row) => row?.state === 'running') : []
				const online = Array.isArray(swarm) ? swarm.filter((row) => row?.online) : []
				return readSignIns({
					machines: signInTargets({guests: running, computers: online}),
					run: async (machine, _cmd, args) => {
						if (machine.kind === 'guest') return guestLoginctl(machine, args, (hostId, name, body, timeout) => connector.call(hostId, name, body, timeout))
						if (machine.kind === 'computer') return computerLoginctl(machine, args, (id, name, body, timeout) => connector.call(id, name, body, timeout))
						return null
					},
				})
			},
		},
		'home.requests': {kind: 'query', run: () => readRequestEvents()},
		'home.places': {kind: 'query', run: () => readPlaces(() => placesStore.list())},
		'home.setPlace': {
			kind: 'mutation',
			run: async (input, {auth}) => {
				ownerOnly(auth, 'set a place')
				const machineId = typeof input?.machineId === 'string' ? input.machineId : ''
				const name = typeof input?.name === 'string' ? input.name : ''
				const hasLat = input?.lat != null && input?.lat !== ''
				const hasLon = input?.lon != null && input?.lon !== ''
				if (hasLat !== hasLon) throw new RpcError('BAD_REQUEST', 'Give both latitude and longitude, or neither.')
				const admin = {name}
				if (hasLat) {
					const lat = input.lat
					const lon = input.lon
					if (typeof lat !== 'number' || typeof lon !== 'number' || !Number.isFinite(lat) || !Number.isFinite(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) {
						throw new RpcError('BAD_REQUEST', 'Latitude is from -90 to 90 and longitude is from -180 to 180.')
					}
					admin.lat = lat
					admin.lon = lon
				}
				const saved = await placesStore.remember({machineId, admin})
				if (!saved) throw new RpcError('BAD_REQUEST', 'That place could not be saved.')
				return saved
			},
		},
		'home.linkSpeeds': {
			kind: 'query',
			run: async (_input, {auth}) => {
				ownerOnly(auth, 'see link speeds')
				try {
					return await linkSpeedStore.list()
				} catch {
					return null
				}
			},
		},
		'home.setLinkSpeed': {
			kind: 'mutation',
			run: async (input, {auth}) => {
				ownerOnly(auth, 'set a link speed')
				const megabits = input?.megabits
				if (megabits !== null && (typeof megabits !== 'number' || !Number.isInteger(megabits) || megabits < 1)) {
					throw new RpcError('BAD_REQUEST', 'Link speed is a whole number of megabits, or empty to clear it.')
				}
				return linkSpeedStore.set({machineId: input?.machineId, megabits})
			},
		},
		'swarm.expectedFullDisks': {
			kind: 'query',
			run: async (_input, {auth}) => {
				ownerOnly(auth, 'see disks that are meant to be full')
				return fullDisks.list()
			},
		},
		'swarm.setExpectedFullDisk': {
			kind: 'mutation',
			run: async (input, {auth}) => {
				ownerOnly(auth, 'say a disk is meant to be full')
				return connector.setExpectedFull(input)
			},
		},
		'files.transfer': {
			kind: 'mutation',
			run: (input, {auth}) => {
				if (crossesComputers(input)) ownerOnly(auth, 'move files between computers')
				return transfer.transfer(input)
			},
		},
		'files.fleetRecents': {
			kind: 'query',
			run: (_input, {auth}) => (ownerOnly(auth, 'read files on other computers'), transfer.fleetRecents()),
		},
		'fleet.addresses': {kind: 'query', run: fleetAddresses},
	})
	let signedInAt = 0
	// After a sign-in or remote unlock from the web, lock the desktop again once nobody is viewing it (Settings ->
	// Security), so the screen isn't left signed in at the server itself. A short wait lets a page
	// reload or a reconnect keep the session.
	let remoteSignIn = false
	let desktopViewers = 0
	let lockTimer = null
	const lockGraceMs = machineOptions.lockGraceMs ?? 60_000
	const scheduleRelockIfIdle = () => {
		if (desktopViewers || !remoteSignIn || security.lockAfterRemote === false) return
		clearTimeout(lockTimer)
		lockTimer = setTimeout(() => {
			if (desktopViewers) return
			remoteSignIn = false
			lockDesktop().catch((e) => console.error('[omarchyd] couldn’t lock the desktop:', e.message))
		}, lockGraceMs)
		lockTimer.unref?.()
	}
	const markRemoteSignIn = () => {
		signedInAt = Date.now()
		remoteSignIn = true
		scheduleRelockIfIdle()
	}
	const viewerJoined = () => {
		desktopViewers++
		clearTimeout(lockTimer)
	}
	const viewerLeft = () => {
		desktopViewers = Math.max(0, desktopViewers - 1)
		scheduleRelockIfIdle()
	}
	const hyprland = createHyprland({
		dataDir,
		home,
		wayvncCtlPath: join(dirname(desktopVncSocket), 'wayvncctl'),
		onRemoteUnlock: markRemoteSignIn,
		keymapFile: () => keyboard.streamKeyboard(),
		...hyprlandOptions,
	})
	clipboardWrite.run = (text) => hyprland.procedures['hyprland.clipboardWrite'].run({text})
	Object.assign(
		procedures,
		Object.fromEntries(
			Object.entries(hyprland.procedures).map(([name, p]) => [
				name,
				{
					kind: p.kind,
					run: (input, {auth}) => {
						ownerOnly(auth, 'render the Hyprland desktop')
						if (factoryResetInProgress && p.kind === 'mutation') {
							throw new RpcError('CONFLICT', 'Factory reset is in progress')
						}
						return p.run(input)
					},
				},
			]),
		),
	)
	async function lockDesktop() {
		if (machineOptions.lockDesktop) return machineOptions.lockDesktop()
		// The owner's own graphical session on this machine: logind tells Omarchy's lock screen.
		const me = os.userInfo().username
		const list = await sh('loginctl', ['list-sessions', '--no-legend'])
		for (const line of list.out.split('\n')) {
			const [id, , user] = line.trim().split(/\s+/)
			if (!id || user !== me) continue
			const type = await sh('loginctl', ['show-session', id, '-p', 'Type', '--value'])
			if (!/wayland|x11/.test(type.out)) continue
			if ((await sh('loginctl', ['lock-session', id])).ok) return
		}
		// Fallback: start the lock screen directly in the desktop.
		const runtime = process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? ''}`
		const socket = (await readdir(runtime).catch(() => [])).find((f) => /^wayland-\d+$/.test(f))
		if (!socket) return
		const r = await sh('systemd-run', ['--user', '--collect', `--setenv=WAYLAND_DISPLAY=${socket}`, `--setenv=XDG_RUNTIME_DIR=${runtime}`, 'hyprlock'])
		if (!r.ok) throw new Error(r.err || 'hyprlock didn’t start')
	}
	const recentSignIn = () => Date.now() - signedInAt < 60_000

	// The Omarchy desktop's screen, shared by wayvnc on 127.0.0.1 only. Start it when it isn't
	// running (the session may have started before it was installed), or explain why it can't run.
	const reachable = (port, ms = 800) =>
		new Promise((resolve) => {
			const c = net.connect({host: '127.0.0.1', port})
			const done = (ok) => (c.destroy(), resolve(ok))
			c.setTimeout(ms, () => done(false))
			c.once('connect', () => done(true))
			c.once('error', () => done(false))
		})
	const sh = async (cmd, args, timeout = 10_000) => {
		const {execFile} = await import('node:child_process')
		return new Promise((resolve) => execFile(cmd, args, {timeout}, (err, out, errOut) => resolve({ok: !err, out: String(out ?? ''), err: String(errOut ?? err?.message ?? '')})))
	}
	// Start at boot without a sign-in. MODC runs as your user's services, which systemd starts at boot
	// only when "linger" is on for you. The installer turns it on with sudo; when that didn't happen
	// (no sudo, an in-app update, an older install), a headless server stayed down after a power cut
	// until someone signed in. Your own linger can usually be turned on without sudo (logind allows it
	// for yourself), so try that once at startup and keep showing the state in Settings.
	const bootStart = {
		async state() {
			const r = await sh('loginctl', ['show-user', os.userInfo().username, '-p', 'Linger', '--value'], 5_000)
			return r.ok ? r.out.trim() === 'yes' : null
		},
		async enable() {
			await sh('loginctl', ['enable-linger', os.userInfo().username], 15_000)
			return (await bootStart.state()) === true
		},
		// Linger only matters once the system has booted. An encrypted system disk (Omarchy's default)
		// asks for its password before anything on it runs, this server included, so after a restart the
		// computer waits at that screen. It boots by itself only when the disk unlocks itself (a TPM,
		// a FIDO key, a Tang server through Clevis, or the key file install.sh adds to the boot image when
		// the owner turns on unattended boot).
		async diskLock() {
			if (machineOptions.diskLock !== undefined) return machineOptions.diskLock
			const src = await sh('findmnt', ['-no', 'SOURCE', '/'], 5_000)
			if (!src.ok) return null
			const dev = src.out.trim().split('[')[0]
			if (!dev.startsWith('/dev/')) return {encrypted: false, unlocksItself: false}
			const stack = await sh('lsblk', ['-s', '-no', 'TYPE', dev], 5_000)
			if (!stack.ok) return null
			if (!stack.out.split(/\s+/).includes('crypt')) return {encrypted: false, unlocksItself: false}
			const text = (await Promise.all(['/proc/cmdline', '/etc/crypttab.initramfs', '/etc/crypttab'].map((f) => readFile(f, 'utf8').catch(() => '')))).join('\n')
			const exists = (f) => stat(f).then(() => true, () => false)
			const [clevis, unattended] = await Promise.all([exists('/usr/lib/initcpio/install/clevis'), exists(UNATTENDED_BOOT_CONF)])
			return {encrypted: true, unlocksItself: clevis || unattended || /tpm2-device|fido2-device/.test(text)}
		},
	}
	// Before a restart or shutdown: if this server wouldn't come back by itself (no linger), turn that
	// on first; if that isn't possible, refuse unless they chose to go ahead anyway. A restart from a
	// phone used to leave a server with no screen down until someone went and signed in at it.
	async function bootGuard(input, what) {
		if (appOptions.run || machineOptions.run) return
		const lock = await bootStart.diskLock().catch(() => null)
		if (what === 'restart' && lock?.encrypted && !lock.unlocksItself && input?.evenIfDiskLocked !== true)
			throw new RpcError(
				'PRECONDITION_FAILED',
				'DISK_LOCKED: This computer’s disk is encrypted, so after restarting it waits at its disk password screen. Nothing on it can start until someone types that password at the computer: not this server, and not remote access.',
			)
		if ((await bootStart.state()) !== false) return
		if (await bootStart.enable()) return
		if (input?.evenIfNoBootStart === true) return
		throw new RpcError(
			'PRECONDITION_FAILED',
			`BOOT_START_OFF: After ${what === 'restart' ? 'restarting' : 'shutting down'}, this server would stay off until someone signs in on it, and it couldn’t turn on starting at boot by itself. On the server, run: sudo loginctl enable-linger ${os.userInfo().username}`,
		)
	}
	if (!process.env.NODE_TEST_CONTEXT && !appOptions.run)
		setTimeout(async () => {
			if ((await bootStart.state()) !== false) return
			const ok = await bootStart.enable()
			console.log(ok ? '[omarchyd] turned on start at boot (loginctl enable-linger)' : `[omarchyd] this server won’t start after a restart until you sign in; run: sudo loginctl enable-linger ${os.userInfo().username}`)
		}, 15_000).unref?.()
	// machines-add-lxc (the one command that sets up containers) on the PATH beside omarchy-server.
	// The installer links it too; servers installed before it existed get the link here.
	if (!process.env.NODE_TEST_CONTEXT && !appOptions.run)
		(async () => {
			const target = join(appDir, 'bin', 'machines-add-lxc')
			const link = join(home, '.local', 'bin', 'machines-add-lxc')
			if (!(await stat(target).catch(() => null))) return
			const st = await lstat(link).catch(() => null)
			if (st && !st.isSymbolicLink()) return
			if (st && (await readlink(link).catch(() => '')) === target) return
			await mkdir(join(home, '.local', 'bin'), {recursive: true})
			if (st) await unlink(link)
			await symlink(target, link)
		})().catch(() => {})
	// The desktop's screen is shared on a private socket in your runtime folder (only you can open
	// it; containers, even on the host network, can't). Older installs shared it on 127.0.0.1:5900,
	// which any program on the server could reach: still used until the share is moved (below).
	const socketUp = (path, ms = 800) =>
		new Promise((resolve) => {
			const c = net.connect({path})
			const done = (ok) => (c.destroy(), resolve(ok))
			c.setTimeout(ms, () => done(false))
			c.once('connect', () => done(true))
			c.once('error', () => done(false))
		})
	// Where the console connects: the private socket when it exists, else the old port.
	async function desktopTarget() {
		if ((await stat(desktopVncSocket).catch(() => null))?.isSocket()) return {path: desktopVncSocket}
		return {host: '127.0.0.1', port: desktopVncPort}
	}
	const desktopUp = async () => (await socketUp(desktopVncSocket)) || (await reachable(desktopVncPort))
	const waitFor = async (_port, seconds) => {
		for (let i = 0; i < seconds * 4; i++) {
			if (await desktopUp()) return true
			await new Promise((r) => setTimeout(r, 250))
		}
		return false
	}
	// Move an older install's desktop share from 127.0.0.1:5900 to the private socket, and give it
	// its own control socket (-S): wayvnc refuses to start while another one, such as a connected
	// computer's on this same desktop, holds the default. Updating is enough (no installer run).
	const DESKTOP_UNIT = `[Unit]
Description=MODC: share this Omarchy desktop with the web app (private socket)
PartOf=graphical-session.target
After=graphical-session.target

[Service]
ExecStartPre=/usr/bin/mkdir -p -m 0700 %t/omarchy-server
ExecStartPre=/usr/bin/rm -f %t/omarchy-server/desktop-vnc.sock
ExecStart=/usr/bin/wayvnc --max-fps=30 -S %t/omarchy-server/wayvncctl --unix-socket %t/omarchy-server/desktop-vnc.sock
Restart=on-failure
RestartSec=3

[Install]
WantedBy=graphical-session.target
`
	async function moveDesktopShare() {
		if (machineOptions.run) return
		const unit = join(process.env.XDG_CONFIG_HOME || join(home, '.config'), 'systemd/user/omarchy-server-desktop.service')
		const text = await readFile(unit, 'utf8').catch(() => null)
		if (text === null || text.includes('omarchy-server/wayvncctl')) return
		await writeFile(unit, DESKTOP_UNIT)
		await sh('systemctl', ['--user', 'daemon-reload'])
		if ((await sh('systemctl', ['--user', 'is-active', 'omarchy-server-desktop.service'])).ok) await sh('systemctl', ['--user', 'restart', 'omarchy-server-desktop.service'])
		// A one-off share started by desktopShare() on the old port.
		await sh('systemctl', ['--user', 'stop', 'omarchy-server-desktop-now.service'])
	}
	moveDesktopShare().catch((e) => console.error('[omarchyd] desktop share', e.message))
	// Restart / shut down: through logind as yourself when allowed, otherwise through the helper.
	async function power(what) {
		if (machineOptions.run) return true // dev/test stand-in
		setTimeout(async () => {
			const r = await sh('systemctl', ['--no-block', what], 10_000)
			if (!r.ok) await storage.helper('power', [what]).catch((e) => console.error('[omarchyd] power', e.message))
		}, 1500)
		return true
	}

	// Wi-Fi through iwd (what Omarchy uses; its Wi-Fi menu is impala on iwctl).
	const wifi = {
		async iface() {
			const nets = await readdir('/sys/class/net').catch(() => [])
			for (const n of nets) if (await readdir(`/sys/class/net/${n}/wireless`).then(() => true, () => false)) return n
			return null
		},
		async supported() {
			return !!(await this.iface()) && (await sh('iwctl', ['--version'], 5000)).ok
		},
		clean: (t) => t.replace(/\x1b\[[0-9;]*m/g, ''),
		async connected() {
			const i = await this.iface()
			if (!i) return {status: 'disconnected'}
			const r = await sh('iwctl', ['station', i, 'show'], 8000)
			const ssid = /Connected network\s+(.+?)\s*$/m.exec(this.clean(r.out))?.[1]
			return ssid ? {status: 'connected', ssid} : {status: 'disconnected'}
		},
		async networks() {
			const i = await this.iface()
			if (!i) return []
			await sh('iwctl', ['station', i, 'scan'], 8000)
			const r = await sh('iwctl', ['station', i, 'get-networks'], 8000)
			const out = []
			for (const raw of this.clean(r.out).split('\n')) {
				const m = /^\s*(>?)\s*(.+?)\s{2,}(psk|open|8021x|wep)\s+(\*+)\s*$/.exec(raw)
				if (m) out.push({ssid: m[2].trim(), signal: Math.round((m[4].length / 4) * 100), authenticated: m[3] !== 'open', active: m[1] === '>'})
			}
			return out
		},
		async connect(input) {
			const i = await this.iface()
			const ssid = String(input?.ssid ?? '')
			if (!i) throw new RpcError('PRECONDITION_FAILED', 'This server has no Wi-Fi')
			if (!ssid || ssid.length > 64 || /[\x00-\x1f]/.test(ssid)) throw new RpcError('BAD_REQUEST', 'Pick a network')
			const pw = typeof input?.password === 'string' ? input.password : null
			const r = await sh('iwctl', [...(pw ? ['--passphrase', pw] : []), 'station', i, 'connect', ssid], 30_000)
			if (!r.ok) throw new RpcError('BAD_GATEWAY', /passphrase|authentication|operation failed/i.test(r.err + r.out) ? 'Couldn’t connect. Check the password.' : `Couldn’t connect to ${ssid}`)
			return true
		},
		async disconnect() {
			const i = await this.iface()
			if (i) await sh('iwctl', ['station', i, 'disconnect'], 10_000)
			return true
		},
	}

	async function desktopShare() {
		if (machineOptions.run) return true // the dev/test stand-in has no desktop
		if (await desktopUp()) return true
		if (!(await readFile('/usr/bin/wayvnc').then(() => true, () => false)))
			throw new RpcError('PRECONDITION_FAILED', 'Screen sharing (wayvnc) isn’t installed. Run the installer again to add it.')
		await sh('systemctl', ['--user', 'reset-failed', 'omarchy-server-desktop.service'])
		await sh('systemctl', ['--user', 'start', 'omarchy-server-desktop.service'])
		if (await waitFor(desktopVncPort, 5)) return true
		// The service may lack the desktop's Wayland details (a session started without passing
		// them to systemd): run wayvnc once with them, found from the running Hyprland.
		const runtime = process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? ''}`
		const socket = (await readdir(runtime).catch(() => [])).find((f) => /^wayland-\d+$/.test(f))
		const hypr = (await readdir(join(runtime, 'hypr')).catch(() => []))[0]
		if (!socket) throw new RpcError('PRECONDITION_FAILED', 'DESKTOP_SIGNED_OUT: The Omarchy desktop is at its sign-in screen, so there’s no screen to show yet.')
		await mkdir(dirname(desktopVncSocket), {recursive: true, mode: 0o700})
		await rm(desktopVncSocket, {force: true})
		await sh('systemd-run', ['--user', '--collect', '--unit=omarchy-server-desktop-now', `--setenv=WAYLAND_DISPLAY=${socket}`, `--setenv=XDG_RUNTIME_DIR=${runtime}`, ...(hypr ? [`--setenv=HYPRLAND_INSTANCE_SIGNATURE=${hypr}`] : []), '/usr/bin/wayvnc', '--max-fps=30', '-S', join(dirname(desktopVncSocket), 'wayvncctl'), '--unix-socket', desktopVncSocket])
		if (await waitFor(desktopVncPort, 5)) return true
		const log = await sh('journalctl', ['--user', '-u', 'omarchy-server-desktop.service', '-u', 'omarchy-server-desktop-now.service', '-n', '3', '--no-pager', '-o', 'cat'])
		const last = log.out.trim().split('\n').filter(Boolean).pop()
		throw new RpcError('BAD_GATEWAY', `The desktop’s screen sharing (wayvnc) didn’t start${last ? `: ${last}` : ''}. Check it with: omarchy-server logs`)
	}
	// The web app's wallpaper is the current Omarchy theme background.
	async function wallpaper(res) {
		const real = await omarchyTheme.currentBackground()
		const type = real && {'.png': 'image/png', '.webp': 'image/webp', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg'}[extname(real).toLowerCase()]
		const data = type ? await readFile(real).catch(() => null) : null
		if (!data) {
			res.writeHead(404)
			return res.end()
		}
		res.writeHead(200, {'content-type': type, 'content-length': data.length, 'cache-control': 'no-cache'})
		res.end(data)
	}

	const server = http.createServer(async (req, res) => {
		const url = new URL(req.url ?? '/', 'http://localhost')
		try {
			if (await oidc.handleHttp(req, res, url)) return
			if (url.pathname === '/assistant/stream' && req.method === 'POST') {
				const auth = accounts.authenticate(req)
				if (!auth) return sendError(res, new RpcError('UNAUTHORIZED', 'Invalid token'))
				return await assistant.handleStream(req, res, auth)
			}
			if (url.pathname.startsWith('/trpc/')) return await handleRpc(req, res, url, procedures, (r) => accounts.authenticate(r) ?? apps.authenticatePublish(r))
			if (url.pathname === '/assets/wallpapers/1.jpg' && req.method === 'GET') return await wallpaper(res)
			// A computer's backup uploading to its own store (its connector's key; add-only, see backups.mjs).
			if (url.pathname.startsWith('/connector/backup/')) {
				const agentId = connector.backup.authenticate(req)
				if (!agentId) return sendJson(res, 401, {error: 'unauthorized'})
				return await backups.handleUpload(req, res, agentId, url.pathname.slice('/connector/backup/'.length))
			}
			// The web server's remote-access gate reads its settings here: non-secret values only, and only
			// for a caller on this machine.
			// The web server's single-sign-on steps (connect-sso.mjs), on this machine only. Nothing secret
			// comes back except, after a verified website sign-in, the owner's local session.
			if (url.pathname.startsWith('/internal/sso/') && req.method === 'POST') {
				const a = String(req.socket.remoteAddress ?? '').replace(/^::ffff:/, '')
				const step = url.pathname.slice('/internal/sso/'.length)
				if ((a !== '::1' && !/^127\./.test(a)) || !['start', 'finish', 'check', 'logout'].includes(step)) {
					res.writeHead(404).end()
					return
				}
				const chunks = []
				let size = 0
				for await (const c of req) {
					size += c.length
					if (size > 4096) break
					chunks.push(c)
				}
				let input = {}
				try {
					input = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
				} catch {}
				const out = await connect.sso[step](input && typeof input === 'object' ? input : {}).catch(() => ({error: 'failed'}))
				res.writeHead(200, {'content-type': 'application/json', 'cache-control': 'no-store'})
				res.end(JSON.stringify(out))
				return
			}
			// This server's own icon, for the web server on this machine to serve to browsers.
			if (url.pathname.startsWith('/internal/branding') && req.method === 'GET') {
				const a = String(req.socket.remoteAddress ?? '').replace(/^::ffff:/, '')
				if (a !== '::1' && !/^127\./.test(a)) {
					res.writeHead(404).end()
					return
				}
				const m = /^\/internal\/branding\/icon-(\d+)\.png$/.exec(url.pathname)
				if (m) {
					const bytes = await looks.iconFile(Number(m[1]))
					if (!bytes) {
						res.writeHead(404).end()
						return
					}
					res.writeHead(200, {'content-type': 'image/png', 'cache-control': 'no-store'})
					res.end(bytes)
					return
				}
				res.writeHead(200, {'content-type': 'application/json', 'cache-control': 'no-store'})
				res.end(JSON.stringify({icon: await looks.icon(), sizes: ICON_SIZES}))
				return
			}
			if (url.pathname === '/internal/remote-gate' && req.method === 'GET') {
				const a = String(req.socket.remoteAddress ?? '').replace(/^::ffff:/, '')
				if (a !== '::1' && !/^127\./.test(a)) {
					res.writeHead(404).end()
					return
				}
				res.writeHead(200, {'content-type': 'application/json', 'cache-control': 'no-store'})
				res.end(JSON.stringify(connect.remoteGate()))
				return
			}
			// A connector updating itself from this server (authenticated with its own key).
			const scriptName = connectorScriptName(url.pathname)
			if (scriptName && req.method === 'GET') {
				const agent = await connector.authenticateAgent(req)
				if (!agent) return sendJson(res, 401, {error: 'unauthorized'})
				const file = await connector.readConnectorFile(scriptName)
				if (!file) return sendJson(res, 404, {error: 'not found'})
				const type = scriptName.endsWith('.py') ? 'text/x-python; charset=utf-8' : 'text/plain; charset=utf-8'
				res.writeHead(200, {'content-type': type, 'content-length': file.bytes.length, 'x-connector-sha256': file.sha256, 'cache-control': 'no-store'})
				return res.end(file.bytes)
			}
			// Add mode: whether this server is taking computers from the network, and a computer's
			// password for a one-time install command (the web app passes the computer's address).
			if (url.pathname === '/connector/add/status' && req.method === 'GET') {
				const r = await connector.addPublicStatus()
				return sendJson(res, r.status, r.body)
			}
			if (url.pathname === '/connector/add/claim' && req.method === 'POST') {
				let size = 0
				const chunks = []
				for await (const c of req) {
					size += c.length
					if (size > 4 * 1024) return sendJson(res, 413, {error: 'Too large'})
					chunks.push(c)
				}
				let body = null
				try {
					body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
				} catch {
					return sendJson(res, 400, {error: 'Bad request'})
				}
				const r = await connector.addClaim(body)
				return sendJson(res, r.status, r.body)
			}
			// A connector trading its one-time pairing code for its own id and key.
			if (url.pathname === '/connector/enroll' && req.method === 'POST') {
				let size = 0
				const chunks = []
				for await (const c of req) {
					size += c.length
					if (size > 64 * 1024) return sendJson(res, 413, {error: 'Too large'})
					chunks.push(c)
				}
				let body = null
				try {
					body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
				} catch {
					return sendJson(res, 400, {error: 'Bad request'})
				}
				const r = await connector.enroll(body)
				return sendJson(res, r.status, r.body)
			}
			// Omarchy's themes and their backgrounds (local only; the web app proxies them).
			if (url.pathname === '/omarchy/themes' && req.method === 'GET') return sendJson(res, 200, await omarchyTheme.list())
			const bg = /^\/omarchy\/background\/(current|[0-9a-f]{16})$/.exec(url.pathname)
			if (bg && req.method === 'GET') return await omarchyTheme.serve(bg[1], res)
			const preview = /^\/omarchy\/preview\/([a-z0-9_][a-z0-9._+-]{0,80})$/.exec(url.pathname)
			if (preview && req.method === 'GET') return await omarchyTheme.servePreview(preview[1], res)
			// The web app asks whether a browser's app session is valid (it never sees it otherwise).
			if (url.pathname === '/app-auth/v1/account/session' && req.method === 'GET') {
				await apps.ready
				const cookie = Object.fromEntries((req.headers.cookie ?? '').split(';').map((c) => c.trim().split('=')).map(([k, ...v]) => [k, v.join('=')]))[APP_COOKIE]
				{
					let value = ''
					try {
						value = decodeURIComponent(cookie ?? '')
					} catch {
						return sendJson(res, 401, {})
					}
					return sendJson(res, apps.checkSession(value) ? 200 : 401, {})
				}
			}
			if (url.pathname === '/api/swarm/files/download' && req.method === 'GET') {
				const auth = accounts.authenticate(req) || accounts.checkUrlToken(url.searchParams.get('token'), req)
				if (!auth) return sendJson(res, 401, {error: 'unauthorized'})
				ownerOnly(auth, 'download files from the local swarm')
				const id = url.searchParams.get('id') ?? ''
				const remotePath = url.searchParams.get('path') ?? ''
				const file = await connector.readRemoteFile(id, remotePath)
				res.writeHead(200, {
					'content-type': 'application/octet-stream',
					'content-length': file.data.length,
					'content-disposition': contentDisposition(file.name),
					'cache-control': 'no-store',
				})
				return res.end(file.data)
			}
			// Owner-only file download for a container. Local files stream from disk; a folder is zipped after it is on disk.
			if (url.pathname === '/api/containers/files/download' && req.method === 'GET') {
				const auth = accounts.authenticate(req) || accounts.checkUrlToken(url.searchParams.get('token'), req)
				if (!auth) return sendJson(res, 401, {error: 'unauthorized'})
				ownerOnly(auth, 'download files from containers')
				let opened
				try {
					opened = await containers.openDownload(url.searchParams.get('name') ?? '', url.searchParams.get('path') ?? '', url.searchParams.get('hostId'))
				} catch (error) {
					const status = error?.code === 'NOT_FOUND' ? 404 : error?.code === 'BAD_REQUEST' ? 400 : error?.code === 'PRECONDITION_FAILED' ? 409 : 500
					return sendJson(res, status, {error: error?.message || 'Download failed'})
				}
				res.writeHead(200, {
					'content-type': opened.type || 'application/octet-stream',
					'content-disposition': contentDisposition(opened.name),
					'cache-control': 'no-store',
				})
				let cleaned = false
				const done = () => {
					if (cleaned) return
					cleaned = true
					void opened.cleanup()
				}
				opened.stream.on('error', () => {
					done()
					res.destroy()
				})
				res.on('close', done)
				return opened.stream.pipe(res)
			}
			if (url.pathname === '/api/containers/files/upload' && req.method === 'POST') {
				const auth = accounts.authenticate(req)
				if (!auth) return sendJson(res, 401, {error: 'unauthorized'})
				ownerOnly(auth, 'upload files to containers')
				allowUploadBody(req)
				return sendJson(res, 200, await containers.acceptUpload(url.searchParams.get('name') ?? '', url.searchParams.get('path') ?? '', req, url.searchParams.get('hostId')))
			}
			if (url.pathname === '/api/swarm/files/upload' && req.method === 'POST') {
				const auth = accounts.authenticate(req)
				if (!auth) return sendJson(res, 401, {error: 'unauthorized'})
				ownerOnly(auth, 'upload files to the local swarm')
				allowUploadBody(req)
				const id = url.searchParams.get('id') ?? ''
				const remotePath = url.searchParams.get('path') ?? ''
				let size = 0
				const chunks = []
				for await (const c of req) {
					size += c.length
					if (size > 20 * 1024 * 1024) return sendJson(res, 413, {error: 'Files larger than 20 MB can’t be transferred through the swarm'})
					chunks.push(c)
				}
				const result = await connector.writeRemoteFile(id, remotePath, Buffer.concat(chunks))
				return sendJson(res, 200, result)
			}
			const fileKind = /^\/api\/files\/(view|download|upload|upload-chunk)$/.exec(url.pathname)?.[1]
			if ((fileKind === 'upload' || fileKind === 'upload-chunk') && req.method === 'POST') {
				const auth = accounts.authenticate(req)
				if (!auth || auth.kind !== 'browser') return sendJson(res, 401, {error: 'unauthorized'})
				allowUploadBody(req)
				return await (fileKind === 'upload' ? files.upload(req, res, url) : files.uploadChunk(req, res, url))
			}
			if ((fileKind === 'view' || fileKind === 'download') && req.method === 'GET') {
				if (!accounts.checkUrlToken(url.searchParams.get('token'), req)) return sendJson(res, 401, {error: 'unauthorized'})
				return await files.serveFile(req, res, url, fileKind)
			}
			// The unlock key is not a file path. The request URL cannot name another file.
			if (url.pathname === '/api/backups/unlock-key' && (req.method === 'GET' || req.method === 'POST')) {
				const auth = accounts.authenticate(req)
				if (!auth || auth.kind !== 'browser') return sendJson(res, 401, {error: 'unauthorized'})
				ownerOnly(auth, 'save or bring back the unlock key')
				return await handleUnlockKeyRequest(req, res, {dataDir, owner: true})
			}
			if (url.pathname === '/api/clips/text' && req.method === 'POST') return await clips.httpText(req, res, url)
			if (url.pathname === '/api/clips/image' && req.method === 'POST') return await clips.httpImage(req, res, url)
			if (url.pathname === '/api/clips/item' && req.method === 'GET') return await clips.httpItem(req, res, url)
			if (url.pathname === '/api/transfers/download' && req.method === 'GET') {
				const auth = accounts.authenticate(req) || accounts.checkUrlToken(url.searchParams.get('token'), req)
				if (!auth) return sendJson(res, 401, {error: 'unauthorized'})
				return await transfers.httpDownload(req, res, auth, url.searchParams.get('id'))
			}
			if (url.pathname === '/hyprland/app-icon' && req.method === 'GET') {
				const auth = accounts.authenticate(req) || accounts.checkUrlToken(url.searchParams.get('token'), req)
				if (!auth) return sendJson(res, 401, {error: 'unauthorized'})
				ownerOnly(auth, 'read native Linux app icons')
				const icon = await hyprland.readAppIcon(url.searchParams.get('id') ?? '')
				if (!icon) return sendJson(res, 404, {error: 'not found'})
				res.writeHead(200, {
					'content-type': icon.contentType,
					'content-length': icon.data.length,
					'content-security-policy': 'sandbox',
					'x-content-type-options': 'nosniff',
					'cache-control': 'private, max-age=3600',
				})
				return res.end(icon.data)
			}
			// This server's tools, for the Hermes agent connected in Settings › Assistant (its own token).
			if (url.pathname === '/mcp') return await hermes.handleMcp(req, res)
			if (url.pathname === '/hyprland/events' && req.method === 'GET') {
				const auth = accounts.authenticate(req)
				if (!auth) return sendJson(res, 401, {error: 'unauthorized'})
				ownerOnly(auth, 'subscribe to Hyprland window events')
				if (allHyprSse.size >= 32) return sendJson(res, 503, {error: 'Too many active Hyprland event subscribers'})
				let closed = false
				let unsub = null
				let keepalive = null
				let buffering = true
				let bufferOverflow = false
				const buffered = []
				const sidKey = auth.sessionId || null
				const cleanup = () => {
					if (closed) return
					closed = true
					allHyprSse.delete(stopStream)
					if (sidKey) {
						const set = hyprSseBySession.get(sidKey)
						if (set) {
							set.delete(stopStream)
							if (set.size === 0) hyprSseBySession.delete(sidKey)
						}
					}
					if (keepalive) clearInterval(keepalive)
					keepalive = null
					if (unsub) unsub()
					unsub = null
				}
				const stopStream = () => {
					cleanup()
					try {
						if (!res.writableEnded) res.end()
					} catch {}
				}
				let lastSentSnapSeq = 0
				const writeEvt = (evt) => {
					if (closed || res.writableEnded) return
					if (evt?.type === 'windows' && typeof evt.seq === 'number') {
						if (evt.seq < lastSentSnapSeq) return
						lastSentSnapSeq = evt.seq
					}
					if (res.writableLength > 256 * 1024) {
						stopStream()
						return
					}
					res.write(`data: ${JSON.stringify(evt)}\n\n`)
				}
				// Subscribe BEFORE taking the initial snapshot (buffering events until an authoritative snapshot is written; if the buffer overflows, re-snapshot before resuming).
				unsub = hyprland.subscribeEvents((evt) => {
					if (closed) return
					if (buffering) {
						if (buffered.length >= 256) bufferOverflow = true
						else buffered.push(evt)
					} else {
						writeEvt(evt)
					}
				})
				if (!unsub) return sendJson(res, 503, {error: 'Too many active Hyprland event subscribers'})
				res.writeHead(200, {'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive'})
				res.socket?.setNoDelay?.(true)
				allHyprSse.add(stopStream)
				if (sidKey) {
					let set = hyprSseBySession.get(sidKey)
					if (!set) {
						set = new Set()
						hyprSseBySession.set(sidKey, set)
					}
					set.add(stopStream)
				}
				req.on('close', cleanup)
				res.on('close', cleanup)
				const sockReady = await hyprland.waitForEventSocketReady?.(1500).catch(() => false)
				if (!sockReady || closed || req.destroyed || res.writableEnded) {
					stopStream()
					return
				}
				let snapOk = false
				for (let attempt = 0; attempt < 3; attempt++) {
					bufferOverflow = false
					buffered.length = 0
					const initSeq = hyprland.nextEventSnapSeq?.() ?? 0
					const initEvtSeq = hyprland.currentEventSeq?.() ?? 0
					const [initial, instanceId] = await Promise.all([
						hyprland.windowsSnapshot().catch(() => null),
						hyprland.currentInstanceId().catch(() => null),
					])
					if (closed || req.destroyed || res.writableEnded) {
						cleanup()
						return
					}
					if (!Array.isArray(initial)) {
						stopStream()
						return
					}
					if (bufferOverflow) continue
					// If the socket's own syncAuthoritative() already buffered a newer snapshot while we queried, drop the stale initSeq snapshot and start from the newer one.
					const newerSnapIdx = buffered.findIndex((e) => e?.type === 'windows' && e.authoritative && typeof e.seq === 'number' && e.seq > initSeq)
					if (newerSnapIdx >= 0) {
						buffered.splice(0, newerSnapIdx)
					} else {
						writeEvt({type: 'windows', instanceId, windows: initial, authoritative: true, seq: initSeq})
						// Drop any incremental event that arrived on .socket2.sock before windowsSnapshot() started (already reflected in initial).
						for (let i = buffered.length - 1; i >= 0; i--) {
							if (typeof buffered[i]?.evtSeq === 'number' && buffered[i].evtSeq <= initEvtSeq) {
								buffered.splice(i, 1)
							}
						}
					}
					snapOk = true
					break
				}
				if (!snapOk || closed || req.destroyed || res.writableEnded) {
					stopStream()
					return
				}
				buffering = false
				for (const evt of buffered.splice(0)) writeEvt(evt)
				if (closed || req.destroyed || res.writableEnded) {
					cleanup()
					return
				}
				keepalive = setInterval(() => {
					if (closed || res.writableEnded) return
					const stillAuthed = accounts.authenticate(req)
					if (!stillAuthed || accounts.getUser(stillAuthed.userId)?.role !== 'owner') {
						stopStream()
						return
					}
					if (res.writableLength > 256 * 1024) {
						stopStream()
						return
					}
					res.write(': ping\n\n')
				}, 20_000)
				keepalive.unref?.()
				return
			}
			sendJson(res, 404, {error: 'not found'})
		} catch (error) {
			if (!res.headersSent) sendError(res, error)
			else res.destroy()
		}
	})
	// VM screens: /machines/console?machineId=…&ticket=… (subprotocol "binary") <-> the machine's
	// VNC unix socket. Only reachable on localhost, and only with a fresh ticket.
	// Your shell runs in tmux, when it's installed, so it survives omarchyd restarts and updates.
	const terminals = createTerminalSessions({
		tmux: terminalTmux === undefined ? createTmux({conf: join(dataDir, 'terminal', 'tmux.conf')}) : terminalTmux,
		// The shared clipboard is one tmux buffer. Save it once, at the clip book’s own size.
		onSharedClip: (userId, text) => {
			clips.keepText(userId, text, {where: 'terminal'}).catch(() => {})
		},
	})
	// Which shells the tab bar lists. A joined computer asks its connector; everything else is a shell here.
	async function tabsFor(auth, input) {
		const place = terminalPlace(input)
		if (place.error) throw new RpcError('BAD_REQUEST', place.error)
		if (place.kind === 'agent') return connector.terminalTabs(place.agentId)
		return terminals.tabs(auth.userId, place.appId || '')
	}
	async function closeTabFor(auth, input, tab) {
		const place = terminalPlace(input)
		if (place.error) throw new RpcError('BAD_REQUEST', place.error)
		if (place.kind === 'agent') return connector.closeTerminalTab(place.agentId, tab)
		await terminals.closeTab(auth.userId, tab, place.appId || '')
		return terminals.tabs(auth.userId, place.appId || '')
	}
	const wss = new WebSocketServer({noServer: true, maxPayload: 16 * 1024 * 1024, perMessageDeflate: false})
	server.on('upgrade', async (req, socket, head) => {
		const refuse = (status) => {
			socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`)
			socket.destroy()
		}
		try {
			const url = new URL(req.url ?? '/', 'http://localhost')
			// A connector on another computer (it signs in with its own key, checked in connector.mjs).
			if (url.pathname === '/connector/ws') return await connector.upgradeAgent(req, socket, head)
			const route = {'/machines/console': 'machines', '/terminal': 'terminal', '/hyprland/stream': 'hyprland'}[url.pathname]
			if (!route) return refuse('404 Not Found')
			const t = tickets.get(url.searchParams.get('ticket') ?? '')
			tickets.delete(url.searchParams.get('ticket') ?? '')
			if (!t || t.expires < Date.now() || t.target !== route) return refuse('401 Unauthorized')
			const owner = (t.role ?? accounts.getUser(t.userId)?.role) === 'owner'
			if (route === 'hyprland') {
				if (factoryResetInProgress) return refuse('503 Service Unavailable')
				if (!owner) return refuse('403 Forbidden')
				if (req.headers.origin) {
					let originHost = null
					try {
						originHost = new URL(req.headers.origin).host
					} catch {}
					if (!originHost || originHost !== req.headers.host) return refuse('403 Forbidden')
				}
				const mode = url.searchParams.get('mode') === 'window' ? 'window' : 'output'
				const address = mode === 'window' ? (url.searchParams.get('address') ?? '') : ''
				if (mode === 'window' && !/^0x[0-9a-f]{4,16}$/i.test(address)) return refuse('400 Bad Request')
				const output = mode === 'output' ? (url.searchParams.get('output') ?? '') : ''
				if (output && !/^[A-Za-z0-9_.-]{1,32}$/.test(output)) return refuse('400 Bad Request')
				const fps = Number(url.searchParams.get('fps') ?? 60)
				const bitrate = Number(url.searchParams.get('bitrate') ?? 22000)
				const audio = url.searchParams.get('audio') === '1'
				const audioCodec = url.searchParams.get('audioCodec') === 'opus' ? 'opus' : 'pcm'
				const rawCodec = url.searchParams.get('codec') ?? 'h264'
				const codec = rawCodec === 'hevc444' || rawCodec === 'hevc10' || rawCodec === 'hevc' ? rawCodec : 'h264'
				const quality = Number(url.searchParams.get('quality') ?? 0)
				const compression = Number(url.searchParams.get('compression') ?? 0)
				const sidKey = t.sessionId || null
				return wss.handleUpgrade(req, socket, head, (ws) => {
					try {
						socket.setNoDelay?.(true)
					} catch {}
					if (sidKey) {
						let set = hyprSocketsBySession.get(sidKey)
						if (!set) {
							set = new Set()
							hyprSocketsBySession.set(sidKey, set)
						}
						set.add(ws)
						ws.once('close', () => {
							set.delete(ws)
							if (set.size === 0) hyprSocketsBySession.delete(sidKey)
						})
					}
					viewerJoined()
					ws.once('close', viewerLeft)
					hyprland.attachStream(ws, {mode, address, output, fps, bitrate, audio, audioCodec, codec, quality, compression}).catch(() => ws.close(1011, 'Hyprland stream failed'))
				})
			}
			// A shell: your own, or one inside an installed app's container.
			if (route === 'terminal') {
				// This process runs as the owner’s user, and a swarm computer’s terminal is the
				// same as managing the swarm (owner-only). Members can’t be given a different OS user.
				if (!owner) return refuse('403 Forbidden')
				const cols = Number(url.searchParams.get('cols'))
				const rows = Number(url.searchParams.get('rows'))
				if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 10 || cols > 500 || rows < 4 || rows > 300) return refuse('400 Bad Request')
				// A computer in the local swarm: its connector opens the shell.
				const agentId = url.searchParams.get('agentId')
				const planFirst = terminalUpgradePlan(url.searchParams)
				// This server's own Podman install. The browser names the task. It is not a shell.
				if (planFirst.kind === 'local-task') {
					return wss.handleUpgrade(req, socket, head, (ws) => attachServerRuntime(ws, {cols, rows}).catch(() => ws.close(1011, 'Podman didn’t install')))
				}
				if (url.searchParams.get('task') && !agentId) return refuse('400 Bad Request')
				if (agentId) {
					if (!/^[0-9a-f]{12}$/.test(agentId)) return refuse('400 Bad Request')
					const plan = terminalUpgradePlan(url.searchParams)
					if (plan.kind === 'refuse') return refuse('400 Bad Request')
					if (plan.kind === 'app-shell') {
						const onHost = await apps.remoteOn(plan.appId, agentId).catch(() => false)
						if (!onHost) return refuse('409 Conflict')
						return wss.handleUpgrade(req, socket, head, (ws) => connector.openChannel(agentId, 'app-shell', ws, {appId: plan.appId, cols, rows}))
					}
					if (plan.kind === 'setup' || plan.kind === 'task' || plan.kind === 'lxc') return wss.handleUpgrade(req, socket, head, (ws) => connector.openChannel(agentId, plan.kind, ws, {task: plan.task, name: plan.name, mode: plan.mode, cols, rows}))
					const sessionParam = url.searchParams.get('session') ?? ''
					const session = /^[A-Za-z0-9._-]{1,40}$/.test(sessionParam) ? sessionParam : 'main'
					const fresh = url.searchParams.get('fresh') === '1'
					return wss.handleUpgrade(req, socket, head, (ws) => connector.openChannel(agentId, 'pty', ws, {cols, rows, session, fresh}))
				}
				// A root shell inside one of this server's containers (Incus).
				const containerId = url.searchParams.get('containerId')
				if (containerId) {
					const mode = url.searchParams.get('containerMode') === 'console' ? 'console' : 'shell'
					const inContainer = await containers.shellFor(containerId, mode).catch(() => null)
					if (!inContainer) return refuse('409 Conflict')
					const fresh = url.searchParams.get('fresh') === '1'
					const tab = url.searchParams.get('session') ?? ''
					if (tab && !TAB_NAME.test(tab)) return refuse('400 Bad Request')
					return wss.handleUpgrade(req, socket, head, (ws) =>
						terminals.attach(ws, {userId: t.userId, appId: `container:${containerId}:${mode}`, tab, cols, rows, fresh, shell: {home, cwd: home, ...inContainer}}).catch(() => ws.close(1011, 'Couldn’t start a shell')),
					)
				}
				const appId = url.searchParams.get('appId')
				const inApp = appId ? await apps.shellFor(appId).catch(() => null) : null
				if (appId && !inApp) return refuse('409 Conflict')
				// Your shell keeps running when you close it; opening it again picks up where you left off.
				const fresh = url.searchParams.get('fresh') === '1'
				// Tabs: each is its own shell (the first is 'main'), including an app's or a container's.
				const tab = url.searchParams.get('session') ?? ''
				if (tab && !TAB_NAME.test(tab)) return refuse('400 Bad Request')
				wss.handleUpgrade(req, socket, head, (ws) =>
					terminals.attach(ws, {userId: t.userId, appId: appId ?? '', tab, cols, rows, fresh, shell: {home, ...(inApp ?? {}), cwd: inApp?.cwd ?? home}}).catch(() => ws.close(1011, 'Couldn’t start a shell')),
				)
				return
			}
			// "desktop" is this server's own Omarchy desktop, shared by wayvnc on 127.0.0.1 only.
			const machineId = url.searchParams.get('machineId') ?? ''
			// A computer in the local swarm: its connector shares its screen. Owner-only, like managing the swarm.
			if (connector.isAgentMachine(machineId)) {
				if (!owner) return refuse('403 Forbidden')
				return wss.handleUpgrade(req, socket, head, (ws) => connector.openChannel(machineId.slice(6), 'vnc', ws))
			}
			// This server's own desktop is the owner's signed-in Omarchy session: owner-only too.
			if (machineId === 'desktop' && !owner) return refuse('403 Forbidden')
			let target
			try {
				target = machineId === 'desktop' ? await desktopTarget() : await machines.vncSocket(machineId)
			} catch (error) {
				if (!(error instanceof RpcError)) throw error
				const message = closeReason(error.message)
				return wss.handleUpgrade(req, socket, head, (ws) => ws.close(1011, message))
			}
			if (!target) return refuse('409 Conflict')
			// Apps opened from the shared screen should open on it (not on the headless display).
			if (machineId === 'desktop') Promise.resolve().then(() => hyprland.focusSharedScreen?.()).catch(() => {})
			if (typeof target === 'object' && target.agentId) return wss.handleUpgrade(req, socket, head, (ws) => connector.openChannel(target.agentId, 'vnc', ws, {guest: target.guest}))
			const vnc = net.connect(typeof target === 'string' ? {path: target} : target)
			vnc.once('error', () => refuse('502 Bad Gateway'))
			vnc.once('connect', () => {
				vnc.removeAllListeners('error')
				wss.handleUpgrade(req, socket, head, (ws) => {
					if (machineId === 'desktop') {
						viewerJoined()
						ws.once('close', viewerLeft)
					}
					// A big burst (the whole screen after signing in) pauses the screen's source until the
					// viewer catches up; only a viewer that reads nothing for a long time is let go.
					const behind = viewerBackpressure(
						ws,
						vnc,
						() => {
							ws.close(1011, 'The viewer fell behind')
							vnc.destroy()
						},
						viewerStallMs ? {stallMs: viewerStallMs} : {},
					)
					vnc.on('data', (d) => {
						if (ws.readyState !== ws.OPEN) return
						ws.send(d, {binary: true})
						behind.check()
					})
					// Using the shared screen (a key or a click) keeps focus on it. Opening the view does this
					// once, but focus can move to the headless RAIL-1 afterwards (an app opened from desktop
					// mode, say), and an app launched next from here would open there, out of sight: Chrome
					// "launching" and never showing. At most every 1.5 s; nothing happens when focus is already here.
					// The key or click waits for that (a few milliseconds), so it lands on the shared screen,
					// and everything after it keeps its order.
					let refocusAt = 0
					let queue = null
					ws.on('message', (d) => {
						if (machineId === 'desktop' && isVncInput(d) && Date.now() - refocusAt >= 1500) {
							refocusAt = Date.now()
							const focused = Promise.race([Promise.resolve().then(() => hyprland.focusSharedScreen?.()), new Promise((r) => setTimeout(r, 1500))]).catch(() => {})
							queue = (queue ?? Promise.resolve()).then(() => focused)
						}
						if (!queue) return vnc.write(d)
						const mine = (queue = queue.then(() => vnc.destroyed || vnc.write(d)))
						mine.then(() => queue === mine && (queue = null))
					})
					vnc.on('close', () => ws.close(1000))
					vnc.on('error', () => ws.terminate())
					ws.on('close', () => (behind.stop(), vnc.destroy()))
					ws.on('error', () => (behind.stop(), vnc.destroy()))
				})
			})
		} catch {
			refuse('500 Internal Server Error')
		}
	})
	await apps.ready
	// Drop leftover deleted-guest swarm records once this start can load the lists.
	await machines.procedures['machines.list'].run().catch((error) => console.error('[omarchyd] startup machines', error?.message ?? error))
	await containers.procedures['containers.list'].run().catch((error) => console.error('[omarchyd] startup containers', error?.message ?? error))
	await new Promise((resolve, reject) => {
		server.once('error', reject)
		server.listen(port, host, resolve)
	})
	// Remove a one-time desktop sign-in an interrupted attempt may have left.
	if (!machineOptions.run) storage.helper('desktop-sign-in-cleanup').catch(() => {})
	// Pools set up by earlier versions: mount them nosuid,nodev too. A helper from before 0.9.4
	// answers "Unknown action" until install.sh is run again; that's fine.
	if (!machineOptions.run)
		storage
			.helper('harden-pools')
			.then((r) => r && r !== '{"fstab":0,"zfs":0}' && console.log('[omarchyd] hardened pool mounts', r))
			.catch(() => {})

	// Once: put the My Own Data Center icon in the Omarchy top bar (servers installed before the
	// icon supported Omarchy's own bar never got it). `omarchy-server widget off` removes it for good.
	const widgetMark = join(dataDir, '.top-bar-widget-added')
	const widgetBin = join(home, '.local', 'bin', 'omarchy-server')
	setTimeout(async () => {
		if (!appOptions.run && !(await readFile(widgetMark).then(() => true, () => false)) && (await readFile(widgetBin).then(() => true, () => false))) {
			const {execFile} = await import('node:child_process')
			execFile(widgetBin, ['widget', 'on'], {timeout: 30_000}, (err) => !err && writeFile(widgetMark, new Date().toISOString()).catch(() => {}))
		}
	}, 20_000).unref?.()

	return {url: `http://${host}:${server.address().port}`, accounts, apps, terminals, hyprland, close: () => {
		sampler.stop()
		const saved = dayHistory.stop()
		connect.close()
		apps.close()
		omarchyPlugins.close?.()
		backups.close()
		unraid.close()
		updater.stop()
		alertRelay.stop()
		connector.close()
		netboot.close()
		revokeAllHyprStreams()
		hyprland.close()
		assistant.chatgpt.close()
		terminals.close()
		return Promise.all([saved, new Promise((r) => server.close(r))])
	}}
}

// The "always use the secure address" choice made while omarchyd kept its own certificate folder.
async function carryOverTls(oldDir, newDir) {
	try {
		const old = await readPolicy(oldDir)
		if (!old.alwaysHttps) return
		if ((await readFile(join(newDir, 'policy.json'), 'utf8').catch(() => null)) !== null) return
		await writePolicy(newDir, old)
	} catch {
		/* nothing to carry over */
	}
}
