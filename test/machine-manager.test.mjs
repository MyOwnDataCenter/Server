import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {test} from 'node:test'

import {
	filterLabel,
	filterSlot,
	healthPill,
	isOffline,
	isOnline,
	managerAccess,
	managerHealth,
	managerPower,
	managerRows,
	managerStats,
	matchesName,
	mergeMotion,
	nextFilter,
	passesFilter,
	containerDownloadLabel,
	managerBusy,
	reachLabel,
	seenFact,
} from '../web/src/fleet/machineManagerLogic.ts'

const read = (path) => readFile(new URL(path, import.meta.url), 'utf8')

test('Machines uses the manager list on phone and desktop, and Manage opens a window on desktop', async () => {
	const settings = await read('../web/src/screens/Settings.tsx')
	assert.doesNotMatch(settings, /Enable pre-release features/)
	assert.doesNotMatch(settings, /usePreRelease/)
	const machines = await read('../web/src/screens/Machines.tsx')
	assert.doesNotMatch(machines, /usePreRelease/)
	assert.doesNotMatch(machines, /phoneManager/)
	assert.match(machines, /containerFleetId/)
	assert.match(machines, /<MachineManager/)
	assert.match(machines, /desk\.open\('machine'/)
	assert.match(machines, /machines-split is-resizable/)
	assert.match(machines, /className="machines-list"/)
	assert.match(machines, /className="machines-detail"/)
	assert.doesNotMatch(machines, /label="Compact"/)
	assert.doesNotMatch(machines, />Compact</)
	assert.match(machines, /name="open"/)
	assert.match(machines, /\/> Flat/)
	assert.match(machines, /flat \? \(/)
	assert.match(machines, /layout=\{bare \? 'nav' : undefined\}/)
	assert.match(machines, /<ServerSheet/)
	assert.match(machines, /<VmMachinePage/)
	assert.doesNotMatch(machines, /<VmView/)
	const openPage = await read('../web/src/machines/page/VmMachinePage.tsx')
	assert.match(openPage, /<MachinePage/)
	assert.doesNotMatch(machines, /<NodeView/)
	const ui = await read('../web/src/fleet/MachineManager.tsx')
	assert.match(ui, /icon="vm"/)
	assert.doesNotMatch(ui, /osLook/)
	assert.match(ui, /filterLabel/)
	assert.match(ui, /nextFilter/)
	assert.match(ui, /MACHINES_FILTER_TIP/)
	assert.match(ui, /Tap again to switch/)
	assert.doesNotMatch(ui, /omarchy-server:mm-filter-tip/)
	const logic = await read('../web/src/fleet/machineManagerLogic.ts')
	for (const word of ['All', 'Physical', 'Virtual', 'Unhealthy', 'Healthy', 'Offline', 'Online']) assert.match(logic, new RegExp(word))
	assert.match(ui, /mergeMotion/)
	assert.match(ui, /prefers-reduced-motion/)
	assert.match(ui, /aria-label="Terminal"/)
	assert.match(ui, /aria-label="Desktop"/)
	assert.match(ui, />\s*Manage\s*</)
	const css = await read('../web/src/styles.css')
	assert.match(css, /\.mm-slot\.is-leave \.mm-slot-in/)
	assert.match(css, /\.mm-slot\.is-enter\.is-in \.mm-slot-in/)
	assert.match(css, /prefers-reduced-motion: reduce/)
	assert.match(ui, /mm-line/)
	assert.match(ui, /is-lines/)
	assert.match(css, /\.mm-line/)
	assert.match(css, /\.pve-nav/)
	assert.match(machines, /omarchy-server:machines-list-width/)
	assert.match(machines, /LIST_WIDTH_MIN = 360/)
	assert.match(machines, /LIST_WIDTH_DEFAULT = 360/)
	assert.match(machines, /role="separator"/)
	assert.match(machines, /onBack=/)
	assert.match(machines, /selectedId=\{frame\.id\}/)
	assert.doesNotMatch(machines, /computerSheet/)
	const page = await read('../web/src/machines/page/MachinePage.tsx')
	assert.match(page, /aria-label=\{backLabel/)
	assert.match(page, /name="back"/)
	assert.match(openPage, /PinButton/)
	assert.match(openPage, /machineStatus/)
	assert.match(openPage, /openStore\(/)
	assert.doesNotMatch(openPage, /on node/)
	assert.doesNotMatch(openPage, /Node “/)
	assert.doesNotMatch(openPage, /DesktopPanel/)
	assert.doesNotMatch(openPage, /Add to desktop/)
	assert.doesNotMatch(openPage, /pve-desktop/)
	assert.doesNotMatch(openPage, /\{m\.state\}/)
	const summary = await read('../web/src/machines/SummaryPanel.tsx')
	assert.match(summary, /<dt>ID<\/dt>/)
	assert.match(summary, /\{d\.vmid\}/)
	const panels = await read('../web/src/machines/panels.tsx')
	assert.doesNotMatch(panels, /label: 'Desktop'/)
	const server = await read('../web/src/fleet/ServerSheet.tsx')
	assert.match(server, /<MachinePage/)
	assert.doesNotMatch(server, /<DetailFrame/)
	assert.match(server, /App Store/)
	assert.doesNotMatch(server, /className="pve-toolbar"/)
	assert.match(server, /current === 'apps' \?/)
	assert.match(server, /<MachineApps computerId=\{SERVER_FLEET_ID\}/)
	assert.match(server, /<LiveFacts/)
	assert.doesNotMatch(server, /title="Now"/)
	assert.doesNotMatch(server, /label="Temperature"/)
	assert.doesNotMatch(server, /id: 'console', label: 'Desktop'/)
	const swarm = await read('../web/src/swarm/Swarm.tsx')
	assert.match(swarm, /<MachinePage/)
	assert.doesNotMatch(swarm, /<DetailFrame/)
	assert.match(swarm, /App Store/)
	assert.match(swarm, /current === 'apps' \?/)
	assert.match(swarm, /<MachineApps computerId=\{a\.id\}/)
	assert.match(swarm, /<LiveFacts/)
	assert.doesNotMatch(swarm, /title="Now"/)
	assert.doesNotMatch(swarm, /id: 'console', label: 'Desktop'/)
	const guest = await read('../web/src/fleet/GuestLive.tsx')
	assert.match(guest, /<LiveFacts/)
	const band = await read('../web/src/machines/page/liveBand.tsx')
	assert.match(band, /<MachineSeen/)
	assert.match(guest, /const stopped = machine\.state === 'stopped'/)
	assert.match(guest, /offline=\{stopped\}/)
	assert.doesNotMatch(guest, /title="Now"/)
	const machineApps = await read('../web/src/fleet/MachineApps.tsx')
	assert.match(machineApps, /Apps are programs that run on this machine/)
	assert.match(machineApps, /Use the App Store button above to install them on/)
	assert.match(machineApps, /machine-apps-empty/)
	assert.match(css, /\.pve-panel \.machine-apps-empty/)
	assert.match(css, /text-wrap: balance/)
	const seen = await read('../web/src/fleet/MachineSeen.tsx')
	assert.match(seen, /label="Up for"/)
	assert.match(seen, /label="Last seen"/)
	assert.match(seen, /toLocaleString\(\)/)
	assert.match(css, /\.machine-seen/)
	assert.doesNotMatch(css, /\.machine-seen \{[^}]*border-top/)
	assert.match(guest, /guestUptimeSeconds/)
	assert.match(guest, /guestPoweredOffAt/)
	assert.match(swarm, /Suspend/)
	assert.match(swarm, /Shut down/)
	assert.match(ui, /name="chevron"/)
	const buttons = await read('../web/src/fleet/PinButton.tsx')
	assert.match(buttons, /Pinned/)
	assert.match(buttons, /: 'Pin'/)
	const guide = await read('../docs/style-guide.md')
	assert.match(guide, /A machine's status is Online or Offline/)
	assert.match(guide, /The button says Pin/)
	assert.match(guide, /disclosure chevron/)
	assert.match(css, /\.machines-split-bar:focus-visible/)
	assert.match(css, /360px 10px/)
	assert.match(css, /min-width: 360px/)
	assert.match(css, /\.pve-split > \.btn:only-of-type/)
	assert.match(css, /\.pve-title/)
	assert.match(css, /\.pve-panel > \.glass\.group \+ \.mx-panel/)
	assert.doesNotMatch(machines, /machinesCompact/)
	const prefsSync = await read('../web/src/prefsSync.ts')
	assert.match(prefsSync, /'machinesCompact'/)
	assert.match(prefsSync, /'statPicks'/)
	assert.match(prefsSync, /'tempPicks'/)
	assert.match(prefsSync, /'tempUnit'/)
	const prefsApi = await read('../server/app.mjs')
	assert.match(prefsApi, /patch\.machinesCompact = machinesCompact/)
	assert.match(prefsApi, /Bad stat choice/)
	assert.match(prefsApi, /Bad temperature choice/)
	assert.match(prefsApi, /Bad temperature unit/)
	const region = await read('../web/src/fleet/StatRegion.tsx')
	assert.match(region, /Choose stats/)
	assert.match(region, /Temperatures/)
	assert.match(region, /Fahrenheit/)
	assert.match(css, /\.temp-dialog:modal/)
	assert.doesNotMatch(css, /\.temp-dialog \{[^}]*display:/)
})

test('filters and search keep the fleet order', () => {
	const rows = [
		{kind: 'server', name: 'Den'},
		{kind: 'computer', name: 'Loft'},
		{kind: 'guest', name: 'V-Machine-001'},
		{kind: 'computer', name: 'Garage'},
	]
	assert.deepEqual(
		managerRows(rows, 'all', '').map((r) => r.name),
		['Den', 'Loft', 'V-Machine-001', 'Garage'],
	)
	assert.deepEqual(
		managerRows(rows, 'physical', '').map((r) => r.name),
		['Den', 'Loft', 'Garage'],
	)
	assert.deepEqual(
		managerRows(rows, 'virtual', 'machine').map((r) => r.name),
		['V-Machine-001'],
	)
	assert.equal(passesFilter('server', 'physical'), true)
	assert.equal(passesFilter('guest', 'physical'), false)
	assert.equal(matchesName('Machine-001', ' 001 '), true)
	assert.equal(matchesName('Machine-001', 'zzz'), false)
})

test('Virtual filter includes containers and guests', () => {
	assert.equal(passesFilter('container', 'virtual'), true)
	assert.equal(passesFilter('container', 'physical'), false)
	assert.equal(passesFilter('guest', 'virtual'), true)
	assert.deepEqual(reachLabel('container', true, 'running'), {kind: 'running', label: 'Online'})
	assert.deepEqual(reachLabel('container', false, 'stopped'), {kind: 'stopped', label: 'Offline'})
	assert.deepEqual(reachLabel('container', false, 'frozen'), {kind: 'stopped', label: 'Paused'})
})

test('Machines list has no LXC containers appendix and wires containers into the fleet', async () => {
	const ui = await read('../web/src/fleet/MachineManager.tsx')
	assert.doesNotMatch(ui, /ContainersInList/)
	assert.doesNotMatch(ui, /LXC containers/)
	assert.match(ui, /member\.kind === 'container'/)
	assert.match(ui, /containerFleetId/)
	assert.match(ui, /hostId: c\.hostId/)
	const machines = await read('../web/src/screens/Machines.tsx')
	assert.match(machines, /containerFleetInput/)
	assert.match(machines, /containers:/)
	assert.match(machines, /isContainerAgent/)
	assert.match(machines, /containerAgent/)
})

test('unhealthy and offline sit beside the type filters', () => {
	const rows = [
		{kind: 'server', name: 'Den', offline: false, health: 'healthy'},
		{kind: 'computer', name: 'Loft', offline: false, health: 'warning'},
		{kind: 'guest', name: 'Paused', offline: false, health: 'unknown'},
		{kind: 'guest', name: 'Down', offline: true, health: 'unknown'},
		{kind: 'computer', name: 'Garage', offline: true, health: 'danger'},
	]
	assert.deepEqual(
		managerRows(rows, 'unhealthy', '').map((r) => r.name),
		['Loft', 'Garage'],
	)
	assert.deepEqual(
		managerRows(rows, 'offline', '').map((r) => r.name),
		['Down', 'Garage'],
	)
	assert.deepEqual(
		managerRows(rows, 'unhealthy', 'gar').map((r) => r.name),
		['Garage'],
	)
	assert.equal(passesFilter('guest', 'offline', {offline: false, health: 'unknown'}), false)
	assert.equal(passesFilter('guest', 'unhealthy', {offline: true, health: 'unknown'}), false)
	assert.equal(passesFilter('computer', 'unhealthy', {offline: false, health: 'danger'}), true)
	assert.deepEqual(
		managerRows(
			[
				{kind: 'server', name: 'Den', offline: false, online: true, health: 'healthy'},
				{kind: 'computer', name: 'Loft', offline: false, online: true, health: 'warning'},
				{kind: 'guest', name: 'Paused', offline: false, online: false, health: 'unknown'},
			],
			'healthy',
			'',
		).map((r) => r.name),
		['Den'],
	)
	assert.deepEqual(
		managerRows(
			[
				{kind: 'server', name: 'Den', offline: false, online: true, health: 'healthy'},
				{kind: 'guest', name: 'Paused', offline: false, online: false, health: 'unknown'},
				{kind: 'guest', name: 'Down', offline: true, online: false, health: 'unknown'},
			],
			'online',
			'',
		).map((r) => r.name),
		['Den'],
	)
	assert.equal(passesFilter('guest', 'healthy', {health: 'unknown'}), false)
	assert.equal(passesFilter('guest', 'online', {online: false, offline: false}), false)
	assert.equal(nextFilter('all', 'kind'), 'physical')
	assert.equal(nextFilter('physical', 'kind'), 'virtual')
	assert.equal(nextFilter('virtual', 'kind'), 'physical')
	assert.equal(nextFilter('virtual', 'health'), 'unhealthy')
	assert.equal(nextFilter('unhealthy', 'health'), 'healthy')
	assert.equal(nextFilter('healthy', 'health'), 'unhealthy')
	assert.equal(nextFilter('all', 'reach'), 'offline')
	assert.equal(nextFilter('offline', 'reach'), 'online')
	assert.equal(nextFilter('online', 'reach'), 'offline')
	assert.equal(nextFilter('online', 'all'), 'all')
	assert.equal(filterSlot('virtual'), 'kind')
	assert.equal(filterSlot('healthy'), 'health')
	assert.equal(filterSlot('online'), 'reach')
	assert.equal(filterSlot('all'), 'all')
	assert.equal(filterLabel('all', 'kind'), 'Physical')
	assert.equal(filterLabel('virtual', 'kind'), 'Virtual')
	assert.equal(filterLabel('healthy', 'health'), 'Healthy')
	assert.equal(filterLabel('online', 'reach'), 'Online')
	assert.equal(isOnline('guest', true, 'running'), true)
	assert.equal(isOnline('guest', false, 'suspended'), false)
	assert.equal(isOnline('guest', false, 'stopped'), false)
	assert.equal(isOnline('computer', true), true)
	assert.equal(isOnline('server', false), false)
	assert.equal(isOffline('guest', false, 'stopped'), true)
	assert.equal(isOffline('guest', false, 'suspended'), false)
	assert.equal(isOffline('guest', false, 'hibernated'), false)
	assert.equal(isOffline('guest', false, 'error'), false)
	assert.equal(isOffline('guest', false, 'starting'), false)
	assert.equal(isOffline('computer', false), true)
	assert.equal(isOffline('server', true), false)
})

test('filter changes keep leavers in their gap and open a gap for new rows', () => {
	const ids = (rows) => rows.map((r) => `${r.id}:${r.phase}`)
	assert.deepEqual(ids(mergeMotion(['A', 'B', 'C', 'D'], ['A', 'C', 'E'])), ['A:stay', 'B:leave', 'C:stay', 'E:enter', 'D:leave'])
	assert.deepEqual(ids(mergeMotion(['A', 'D'], ['A', 'B', 'C', 'D'])), ['A:stay', 'B:enter', 'C:enter', 'D:stay'])
	assert.deepEqual(ids(mergeMotion(['A', 'B', 'C', 'D'], ['A', 'D'])), ['A:stay', 'B:leave', 'C:leave', 'D:stay'])
	assert.deepEqual(ids(mergeMotion(['A', 'B'], ['C', 'D'])), ['C:enter', 'D:enter', 'A:leave', 'B:leave'])
	assert.deepEqual(ids(mergeMotion(['B', 'A'], ['C', 'A'])), ['C:enter', 'B:leave', 'A:stay'])
	assert.deepEqual(ids(mergeMotion(['A', 'B', 'C', 'E', 'D'], ['A', 'B', 'C'])), ['A:stay', 'B:stay', 'C:stay', 'E:leave', 'D:leave'])
	assert.deepEqual(ids(mergeMotion(['A', 'B'], ['A', 'B'])), ['A:stay', 'B:stay'])
	assert.deepEqual(ids(mergeMotion([], ['A'])), ['A:enter'])
	assert.deepEqual(ids(mergeMotion(['A'], [])), ['A:leave'])
})

test('reachability and health stay inside the readings we have', () => {
	assert.deepEqual(reachLabel('computer', true), {kind: 'running', label: 'Online'})
	assert.deepEqual(reachLabel('guest', false, 'suspended'), {kind: 'stopped', label: 'Paused'})
	assert.deepEqual(reachLabel('guest', false, 'error'), {kind: 'error', label: 'Error'})
	assert.deepEqual(reachLabel('guest', false, 'downloading'), {kind: 'busy', label: 'Downloading'})
	assert.deepEqual(reachLabel('guest', false, 'downloading', 79), {kind: 'busy', label: 'Downloading 79%'})
	assert.deepEqual(reachLabel('guest', false, 'downloading', 0), {kind: 'busy', label: 'Downloading'})
	assert.equal(containerDownloadLabel('Downloading 45%'), 'Downloading 45%')
	assert.equal(containerDownloadLabel('Downloading'), 'Downloading')
	assert.equal(containerDownloadLabel('Downloading 0%'), 'Downloading')
	assert.equal(containerDownloadLabel('Unpacking image: 20%'), null)
	assert.equal(managerBusy('guest', 'downloading', false), true)
	assert.deepEqual(managerPower({kind: 'guest', online: false, manage: false, state: 'downloading'}), [])
	// Shut down waits for the guest; Stop turns it off now. While a request is in flight, nothing is offered.
	assert.deepEqual(managerPower({kind: 'guest', online: true, manage: false, state: 'stopping', pending: true, shutdownWait: true}), ['stop', 'keepOn'])
	assert.deepEqual(managerPower({kind: 'guest', online: true, manage: false, state: 'stopping', pending: true, shutdownWait: true, inFlight: true}), [])
	// Hibernating or a turn-off in progress also say Stopping; the server would refuse Stop then.
	assert.deepEqual(managerPower({kind: 'guest', online: true, manage: false, state: 'stopping', pending: true}), [])
	assert.deepEqual(managerPower({kind: 'guest', online: true, manage: false, state: 'starting'}), [])
	assert.equal(managerHealth({kind: 'guest', online: true, connectorOnline: false, alert: null, gauges: [{name: 'CPU', percent: 10, ready: true}]}), 'unknown')
	assert.equal(managerHealth({kind: 'computer', online: false, connectorOnline: false, alert: 'critical', gauges: []}), 'unknown')
	assert.equal(managerHealth({kind: 'computer', online: true, connectorOnline: true, alert: 'critical', gauges: []}), 'danger')
	assert.equal(managerHealth({kind: 'computer', online: true, connectorOnline: true, alert: 'warning', gauges: [{name: 'CPU', percent: 10, ready: true}]}), 'warning')
	assert.equal(managerHealth({kind: 'server', online: true, connectorOnline: true, alert: null, gauges: [{name: 'CPU', percent: 91, ready: true}]}), 'danger')
	assert.equal(managerHealth({kind: 'server', online: true, connectorOnline: true, alert: null, gauges: [{name: 'Battery', percent: 20, ready: true}]}), 'warning')
	assert.equal(managerHealth({kind: 'server', online: true, connectorOnline: true, alert: null, gauges: [{name: 'CPU', percent: 10, ready: true}]}), 'healthy')
	assert.equal(managerHealth({kind: 'server', online: true, connectorOnline: true, alert: null, gauges: []}), 'unknown')
	assert.equal(healthPill('unknown').label, 'Unknown')
})

test('power, terminal, and desktop follow state and grants', () => {
	assert.deepEqual(managerPower({kind: 'server', online: true, manage: true}), [])
	assert.deepEqual(managerPower({kind: 'computer', online: false, manage: true}), [])
	assert.deepEqual(managerPower({kind: 'computer', online: true, manage: true}), ['suspend', 'reboot', 'shutdown'])
	assert.deepEqual(managerPower({kind: 'computer', online: true, manage: false}), [])
	assert.deepEqual(managerPower({kind: 'guest', online: false, manage: false, state: 'stopped'}), ['start'])
	assert.deepEqual(managerPower({kind: 'guest', online: false, manage: false, state: 'hibernated'}), ['resume'])
	assert.deepEqual(managerPower({kind: 'guest', online: true, manage: false, state: 'running'}), ['shutdown', 'reboot', 'pause'])
	assert.deepEqual(managerPower({kind: 'guest', online: false, manage: false, state: 'suspended'}), ['resume', 'stop'])
	assert.deepEqual(managerPower({kind: 'guest', online: false, manage: false, state: 'starting'}), [])
	const guest = {kind: 'guest', owner: false, serverTerminal: false, desktopGranted: false, desktopOk: false}
	assert.deepEqual(managerAccess({...guest, linkOnline: false, terminalGranted: false, guestRunning: true}), {terminal: false, desktop: true})
	assert.deepEqual(managerAccess({...guest, linkOnline: true, terminalGranted: true, guestRunning: true}), {terminal: true, desktop: true})
	assert.deepEqual(managerAccess({...guest, linkOnline: true, terminalGranted: true, guestRunning: false}), {terminal: false, desktop: false})
	assert.deepEqual(managerAccess({kind: 'computer', linkOnline: true, owner: false, serverTerminal: false, terminalGranted: true, desktopGranted: true, desktopOk: false, guestRunning: false}), {terminal: true, desktop: false})
	assert.deepEqual(managerAccess({kind: 'server', linkOnline: true, owner: true, serverTerminal: true, terminalGranted: false, desktopGranted: false, desktopOk: false, guestRunning: false}), {terminal: true, desktop: true})
	assert.deepEqual(managerAccess({kind: 'server', linkOnline: true, owner: false, serverTerminal: false, terminalGranted: false, desktopGranted: false, desktopOk: false, guestRunning: false}), {terminal: false, desktop: false})
})

test('squares use real readings, and up time replaces last seen', () => {
	const stats = managerStats({
		gauges: [{k: 'CPU', icon: 'cpu', p: 18.2, ready: true}],
		temp: null,
		diskSizeGb: 32,
	})
	assert.deepEqual(
		stats.map((s) => [s.label, s.text, s.dial]),
		[
			['CPU', '18%', true],
			['Storage', '? of 32 GB', true],
		],
	)
	const withTemp = managerStats({gauges: [{k: 'CPU', icon: 'cpu', p: 0, ready: false}], temp: 61.2, diskSizeGb: null})
	assert.equal(withTemp[1].text, '61°')
	assert.equal(withTemp[1].dial, true)
	const now = Date.parse('2026-11-23T12:00:00Z')
	assert.deepEqual(seenFact(true, 9000, null, now), {label: 'Up time', text: '2h 30m'})
	assert.equal(seenFact(true, undefined, now - 86_400_000, now), null)
	assert.deepEqual(seenFact(false, undefined, now - 3 * 86_400_000, now), {label: 'Last seen', text: '3d 0h ago'})
	assert.equal(seenFact(false, undefined, null, now), null)
})

test('the list uses the account drawing and does not keep a separate dial choice', async () => {
	const ui = await read('../web/src/fleet/MachineManager.tsx')
	assert.match(ui, /StatRegion/)
	assert.match(ui, /LiveStats/)
	assert.doesNotMatch(ui, /MANAGER_DIALS_KEY/)
	assert.doesNotMatch(ui, /setDials/)
	const openAnother = ui.slice(ui.indexOf('const toggle = (id: string)'), ui.indexOf('return (', ui.indexOf('const toggle = (id: string)')))
	assert.match(openAnother, /setOpenId/)
	assert.doesNotMatch(openAnother, /setDials/)
	const filterCollapse = ui.slice(ui.indexOf('}, [queryText, filter])') - 80, ui.indexOf('}, [queryText, filter])'))
	assert.doesNotMatch(filterCollapse, /setDials/)
	const leaveList = ui.slice(ui.indexOf('if (openId && !matched.includes(openId))'), ui.indexOf('}, [rowKey, openId])'))
	assert.doesNotMatch(leaveList, /setDials/)
})

test('a container card uses the shared stats when its connector is online', async () => {
	const ui = await read('../web/src/fleet/MachineManager.tsx')
	const row = ui.slice(ui.indexOf('function ContainerFleetRow'), ui.indexOf('export function MachineManager'))
	assert.match(row, /const connectorOnline = !!agent\?\.online/)
	assert.match(row, /connectorOnline \? \(\s*<LiveStats metrics=\{agent\?\.metrics\}/)
	assert.match(row, /empty=\{noReadings\}/)
	assert.match(row, /\) : \(\s*quiet\s*\)/)
	assert.match(row, /className="quiet"/)
	assert.match(row, /GB memory in use/)
})

test('a joined computer’s manage page can create a virtual machine', async () => {
	const swarm = await read('../web/src/swarm/Swarm.tsx')
	assert.match(swarm, /onCreateVm/)
	assert.match(swarm, /VmSection/)
	assert.doesNotMatch(swarm, /Create VM/)
	assert.match(swarm, /Virtual machines/)
	const section = await read('../web/src/fleet/GuestSection.tsx')
	assert.match(section, /Create a virtual machine/)
	assert.match(section, /guestListStatus/)
	const machines = await read('../web/src/screens/Machines.tsx')
	assert.match(machines, /LocalSwarm[\s\S]*onCreateVm=\{setCreateHost\}/)
})

test('a machine sheet creates a virtual machine on that machine, and Machines → Add still asks where', async () => {
	const machines = await read('../web/src/screens/Machines.tsx')
	assert.match(machines, /onCreateVm=\{\(\) => setCreateHost\(\{id: host\.id, name: host\.name\}\)\}/)
	assert.match(machines, /onCreateVm=\{\(\) => setCreateHost\(\{id: SERVER_FLEET_ID, name: serverName\}\)\}/)
	const managerCall = machines.slice(machines.indexOf('<MachineManager'), machines.indexOf('dismissedTutorials'))
	assert.ok(managerCall.length > 0, 'MachineManager')
	assert.doesNotMatch(managerCall, /SERVER_FLEET_ID/)
	assert.match(machines, /host=\{createHost \?\? undefined\}/)
	const window = await read('../web/src/screens/MachineWindow.tsx')
	assert.match(window, /onCreateVm=\{\(\) => setCreateHost\(\{id: computer\.id, name: computer\.name\}\)\}/)
	assert.match(window, /onCreateVm=\{\(\) => setCreateHost\(\{id: SERVER_FLEET_ID, name: serverName\}\)\}/)
	const form = await read('../web/src/CreateMachine.tsx')
	assert.match(form, /Where should it run\?/)
	assert.doesNotMatch(form, /host \?\? \{id: 'server', name: 'This server'\}/)
	const server = await read('../web/src/fleet/ServerSheet.tsx')
	assert.match(server, /label: 'Virtual machines'[\s\S]*onCreate=\{onCreateVm\}/)
})

test('a VM host stays unpickable until its capability check finishes', async () => {
	const form = await read('../web/src/CreateMachine.tsx')
	const pick = form.slice(form.indexOf('function HostVmPick'), form.indexOf('export function CreateMachine'))
	assert.ok(pick.length > 0, 'HostVmPick')
	assert.match(pick, /libvirtAvailable === true/)
	assert.match(pick, /caps\.isPending/)
	assert.match(pick, /caps\.isError && !ready/)
})

test('a failed joined-computer list does not skip the VM host picker', async () => {
	const form = await read('../web/src/CreateMachine.tsx')
	const host = form.slice(form.indexOf('function CreateMachineHost'), form.indexOf('function LocalCreateMachine'))
	assert.ok(host.length > 0, 'CreateMachineHost')
	assert.match(host, /swarmFailed/)
	assert.match(host, /swarm\.isPending && !swarm\.isFetched/)
	assert.doesNotMatch(host, /\{swarm\.isPending \?/)
	assert.doesNotMatch(host, /!swarm\.isPending && hosts\.length <= 1/)
})

test('a lone VM host does not flash the host picker', async () => {
	const form = await read('../web/src/CreateMachine.tsx')
	const host = form.slice(form.indexOf('function CreateMachineHost'), form.indexOf('function LocalCreateMachine'))
	assert.ok(host.length > 0, 'CreateMachineHost')
	assert.match(host, /swarm\.isSuccess && computers\.length === 0/)
	assert.match(host, /if \(onlyHost && !picked\) setPicked\(onlyHost\)/)
	assert.doesNotMatch(host, /setHost\(hosts\[0\]/)
})

test('a joined computer lists and creates its own LXC containers', async () => {
	const swarm = await read('../web/src/swarm/Swarm.tsx')
	assert.match(swarm, /label: 'Containers'/)
	assert.match(swarm, /HostContainers/)
	assert.match(swarm, /hostId=\{a\.id\}/)
	assert.match(swarm, /hostName=\{a\.name\}/)
	assert.match(swarm, /may\(a, 'containers'\)/)
	const ui = await read('../web/src/containers/ContainerList.tsx')
	const panel = ui.slice(ui.indexOf('export function HostContainers'), ui.indexOf('export function ContainerSheet'))
	assert.ok(panel.length > 0, 'HostContainers')
	assert.match(panel, /c\.hostId === hostId/)
	assert.match(panel, /No containers on \{hostName\}/)
	assert.match(panel, /Add a container/)
	assert.doesNotMatch(ui, /New container/)
	assert.match(panel, /lockedHost=\{\{id: hostId, name: hostName\}\}/)
	assert.match(panel, /ContainerDetail|ContainerSheet/)
	const manager = await read('../web/src/fleet/MachineManager.tsx')
	assert.doesNotMatch(manager, /LXC containers/)
})

test('a machine sheet adds an LXC container on that machine, and Machines → Add still asks where', async () => {
	const list = await read('../web/src/containers/ContainerList.tsx')
	const panel = list.slice(list.indexOf('export function ContainersPanel'), list.indexOf('export function HostContainers'))
	assert.ok(panel.length > 0, 'ContainersPanel')
	assert.match(panel, /lockedHost=\{\{id: SERVER_FLEET_ID, name: serverName\}\}/)
	const ui = await read('../web/src/containers/CreateContainerSheet.tsx')
	const sheet = ui.slice(ui.indexOf('export function NewContainerSheet'), ui.indexOf('function RemoteContainerSetup'))
	assert.ok(sheet.length > 0, 'NewContainerSheet')
	assert.match(sheet, /<CreateContainer /)
	assert.doesNotMatch(sheet, /lockedHost/)
	assert.match(ui, /Where should it run\?/)
	const server = await read('../web/src/fleet/ServerSheet.tsx')
	assert.match(server, /label: 'Containers'[\s\S]*<ContainersPanel serverName=\{name\} onOpen=\{onOpenContainer\} \/>/)
})

test('setting up Incus on a joined computer runs the command on that computer', async () => {
	const ui = await read('../web/src/containers/CreateContainerSheet.tsx')
	const setupAt = ui.indexOf('function SetUp')
	assert.ok(setupAt > 0)
	const setup = ui.slice(setupAt, ui.indexOf('const NAME ='))
	assert.match(setup, /computer\?: \{id: string; name: string\}/)
	assert.match(setup, /if \(computer\) return <RemoteContainerSetup/)
	assert.match(setup, /on this server/)
	assert.match(setup, /openTerminalWith\(status\.setupCommand\)/)
	assert.doesNotMatch(setup, /openTerminalWith\(status\.setupCommand, computer\)/)
	const remoteAt = ui.indexOf('function RemoteContainerSetup')
	assert.ok(remoteAt > 0)
	const remote = ui.slice(remoteAt, setupAt)
	assert.match(remote, /<ConnectorTask/)
	assert.match(remote, /containerSetupUrl\(computer\.id\)/)
	assert.match(remote, /computer\.name/)
	assert.doesNotMatch(remote, /setupCommand/)
	assert.doesNotMatch(remote, /openTerminalWith/)
	let taskUi = ''
	try {
		taskUi = await read('../web/src/swarm/ConnectorTask.tsx')
	} catch {
		taskUi = ''
	}
	assert.match(taskUi, /sudoPromptWaiting/)
	assert.match(taskUi, /type="password"/)
	assert.match(taskUi, /<pre/)
	const rowAt = ui.indexOf('function HostStatusRow')
	assert.ok(rowAt > 0)
	const row = ui.slice(rowAt, ui.indexOf('function CreateContainer'))
	assert.match(row, /computer=\{host\}/)
	const pickAt = ui.indexOf('function HostPick')
	assert.ok(pickAt > 0)
	const pick = ui.slice(pickAt, rowAt)
	assert.match(pick, /useHostContainerStatus\(host\.id, online\)/)
	assert.doesNotMatch(pick, /!unavailable/)
	const hookAt = ui.indexOf('function useHostContainerStatus')
	assert.ok(hookAt > 0)
	const hook = ui.slice(hookAt, pickAt)
	assert.match(hook, /queryKey: \['containers\.hostStatus', hostId\]/)
	assert.match(hook, /staleTime: 0/)
	assert.match(hook, /q\.state\.data && !q\.state\.data\.available \? 5000 : false/)
	const event = await read('../web/src/terminalEvent.ts')
	assert.match(event, /agent: computer/)
	const app = await read('../web/src/App.tsx')
	assert.match(app, /terminalRequest/)
	const desktop = await read('../web/src/desktop/Desktop.tsx')
	assert.match(desktop, /agent=\{win\.payload\?\.agent\}/)
	assert.match(desktop, /sameShellWindows\(winsRef\.current, term, agent\)/)
	assert.match(desktop, /sameShellWindows\(sameKey, payload\?\.term, payload\?\.agent\)/)
})

test('the flat container page hides Back and leaves by popping the stack', async () => {
	const machines = await read('../web/src/screens/Machines.tsx')
	const at = machines.indexOf("if (frame.kind === 'container')")
	assert.ok(at > 0)
	const back = machines.slice(at, at + 500)
	assert.match(back, /headerBack=\{false\}/)
	assert.match(back, /onBack=\{leaveMember\}/)
	assert.doesNotMatch(back, /openMember\('computer'/)
	assert.doesNotMatch(back, /openMember\('server'/)
})

test('a running machine with changes waiting for a restart keeps its power buttons', async () => {
	// pending means "applies on the next start", not "an action is running": it must not hide buttons.
	assert.deepEqual(managerPower({kind: 'guest', online: true, manage: false, state: 'running', pending: false}), ['shutdown', 'reboot', 'pause'])
	const ui = await read('../web/src/fleet/MachineManager.tsx')
	assert.match(ui, /const busy = managerBusy\('guest', machine\.state, !!power\.pending\)/)
	assert.doesNotMatch(ui, /managerBusy\('guest', machine\.state, !!\(power\.pending \|\| machine\.pending\)\)/)
})

test('Shut down asks say what will happen, everywhere it is offered', async () => {
	const {shutdownPromise} = await import('../web/src/machines/shutdown.ts')
	assert.match(shutdownPromise(undefined), /If it’s still on after 3 minutes, it’s turned off and unsaved work inside it is lost\./)
	assert.match(shutdownPromise(600), /after 10 minutes/)
	assert.match(shutdownPromise(0), /keeps running until you stop it/)
	assert.doesNotMatch(shutdownPromise(0), /turned off/)
	for (const file of ['../web/src/machines/panels.tsx', '../web/src/desktop/Desktop.tsx']) {
		const ui = await read(file)
		assert.doesNotMatch(ui, /The machine is asked to shut down, like pressing its power button\.'/, `${file} explains the turn-off`)
		assert.match(ui, /shutdownPromise\(/)
	}
})
