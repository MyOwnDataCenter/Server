import assert from 'node:assert/strict'
import {test} from 'node:test'

import {OPTIMIZE_GOALS, planPlacement} from '../web/src/fleet/optimize.ts'

// A computer: 16 GB memory, 500 GB disk, 8 cores, online, allowed to run VMs and containers.
const host = (id, over = {}) => ({
	id,
	name: id[0].toUpperCase() + id.slice(1),
	online: true,
	vms: true,
	containers: true,
	arch: 'x86_64',
	cores: 8,
	cpuPct: 10,
	memTotalMb: 16384,
	memUsedMb: 4096,
	diskTotalMb: 512000,
	diskUsedMb: 100000,
	battery: false,
	onlineShare: 1,
	...over,
})
const vm = (id, hostId, over = {}) => ({kind: 'vm', id, name: id, hostId, running: true, memMb: 4096, diskMb: 32768, cpuCores: 1, important: false, busy: false, ...over})
const ct = (id, hostId, over = {}) => ({...vm(id, hostId, over), kind: 'container', ...over})

test('there are four goals to choose from, each said plainly', () => {
	assert.deepEqual(
		OPTIMIZE_GOALS.map((g) => g.id),
		['balance', 'room', 'fewer', 'uptime'],
	)
	for (const g of OPTIMIZE_GOALS) assert.ok(g.label && g.detail.endsWith('.'))
})

test('balance: a busy computer gives a VM to an idle one, with the reason and before and after', () => {
	const hosts = [host('server', {server: true, memUsedMb: 14745}), host('mini', {memUsedMb: 2048})]
	const guests = [vm('plex', 'server', {memMb: 6144}), vm('db', 'server', {memMb: 4096}), vm('small', 'mini', {memMb: 1024})]
	const plan = planPlacement('balance', hosts, guests)
	assert.ok(plan.moves.length >= 1)
	assert.deepEqual(plan.moves[0], {kind: 'vm', id: 'plex', name: 'plex', from: 'server', to: 'mini', fromName: 'Server', toName: 'Mini', reason: 'Server is busier (90% memory) than Mini (13% memory).'})
	const server = plan.hosts.find((h) => h.id === 'server')
	assert.ok(server.before.mem > 0.89 && server.after.mem < server.before.mem)
	const mini = plan.hosts.find((h) => h.id === 'mini')
	assert.ok(mini.after.mem > mini.before.mem && mini.after.mem <= 0.9)
})

test('balance: an even spread, or nowhere to go, suggests nothing', () => {
	const even = planPlacement('balance', [host('server', {server: true}), host('mini')], [vm('a', 'server'), vm('b', 'mini')])
	assert.deepEqual(even.moves, [])
	const alone = planPlacement('balance', [host('server', {server: true, memUsedMb: 15000})], [vm('a', 'server')])
	assert.deepEqual(alone.moves, [])
	assert.match(alone.notes.join(' '), /Join another computer/)
	assert.equal(alone.blocked, true)
	assert.equal(even.blocked, false)
})

test('never past the limits, and never to a computer that can’t take it', () => {
	const busy = host('server', {server: true, memUsedMb: 15500})
	const guests = [vm('big', 'server', {memMb: 12288})]
	// Would push Mini past 90% memory.
	assert.deepEqual(planPlacement('balance', [busy, host('mini', {memUsedMb: 4096})], guests).moves, [])
	// Offline, not allowed VMs, another CPU type, memory or disk not known: none get it.
	for (const over of [{online: false}, {vms: false}, {arch: 'aarch64'}, {memTotalMb: null}, {diskUsedMb: null}]) {
		const plan = planPlacement('balance', [busy, host('mini', {memUsedMb: 0, ...over})], [vm('a', 'server', {memMb: 6144})])
		assert.deepEqual(plan.moves, [], JSON.stringify(over))
	}
	// A container isn't sent where only VMs are allowed.
	assert.deepEqual(planPlacement('balance', [busy, host('mini', {memUsedMb: 0, containers: false})], [ct('c', 'server', {memMb: 6144})]).moves, [])
	// A guest that's busy (installing, moving) stays put.
	assert.deepEqual(planPlacement('balance', [busy, host('mini', {memUsedMb: 0})], [vm('a', 'server', {memMb: 6144, busy: true})]).moves, [])
	// Disk: a VM whose disk wouldn't fit stays.
	assert.deepEqual(planPlacement('balance', [busy, host('mini', {memUsedMb: 0, diskUsedMb: 450000})], [vm('a', 'server', {memMb: 6144, diskMb: 40000})]).moves, [])
})

test('measured CPU counts; unmeasured CPU is never made up', () => {
	const hosts = [host('server', {server: true, cpuPct: 95, memUsedMb: 4096}), host('mini', {cpuPct: 5})]
	const measured = planPlacement('balance', hosts, [vm('encoder', 'server', {cpuCores: 5, memMb: 2048})])
	assert.equal(measured.moves[0]?.to, 'mini', 'the CPU-heavy VM goes to the idle computer')
	assert.match(measured.moves[0].reason, /95% CPU/)
	const unknown = planPlacement('balance', hosts, [vm('encoder', 'server', {cpuCores: null, memMb: 2048})])
	assert.deepEqual(unknown.moves, [], 'without a measurement, nothing is assumed about its CPU')
	assert.match(unknown.notes.join(' '), /CPU use isn’t measured/)
	// The destination's CPU limit holds when the use is known.
	const hot = planPlacement('balance', [host('server', {server: true, cpuPct: 95}), host('mini', {cpuPct: 70})], [vm('encoder', 'server', {cpuCores: 3, memMb: 1024})])
	assert.deepEqual(hot.moves, [])
})

test('room to grow: off a computer whose memory is getting full, and never a guest that’s off', () => {
	const hosts = [host('server', {server: true, memUsedMb: 14500}), host('nas', {memTotalMb: 65536, memUsedMb: 8000})]
	const plan = planPlacement('room', hosts, [vm('web', 'server', {memMb: 6144}), ct('archive', 'server', {running: false, memMb: 2048, diskMb: 200000})])
	assert.equal(plan.moves.length, 1)
	assert.equal(plan.moves[0].name, 'web')
	assert.equal(plan.moves[0].reason, 'Server is getting full (89% memory); Nas has room (12% memory).')
	// Disk isn't estimated (a VM's disk size is what it may grow to), only checked where it goes.
	assert.deepEqual(Object.keys(plan.hosts[0].before).sort(), ['cpu', 'mem'])
})

test('use fewer computers: a lightly used computer is emptied onto the others, never this server', () => {
	const hosts = [host('server', {server: true, memUsedMb: 6000}), host('laptop', {memUsedMb: 3000}), host('mini', {memUsedMb: 9000})]
	const guests = [vm('a', 'laptop', {memMb: 1024}), ct('b', 'laptop', {memMb: 512}), vm('c', 'mini', {memMb: 6144}), vm('d', 'server', {memMb: 2048})]
	const plan = planPlacement('fewer', hosts, guests)
	assert.deepEqual(plan.freed[0], 'Laptop')
	const fromLaptop = plan.moves.filter((m) => m.from === 'laptop')
	assert.deepEqual(fromLaptop.map((m) => m.name).sort(), ['a', 'b'])
	assert.ok(plan.moves.every((m) => m.from !== 'server'), 'this server is never emptied')
	assert.ok(fromLaptop.every((m) => m.reason === 'Leaves Laptop with no VMs or containers.'))
	for (const h of plan.hosts) if (h.after.mem != null && h.id !== 'laptop') assert.ok(h.after.mem <= 0.85, `${h.id} stays below 85%`)
	// All or nothing: if one guest can't be placed, that computer isn't half emptied.
	const stuck = planPlacement('fewer', [host('server', {server: true, memUsedMb: 12000}), host('laptop')], [vm('huge', 'laptop', {memMb: 8192}), vm('tiny', 'laptop', {memMb: 256})])
	assert.deepEqual(stuck.moves, [])
	assert.match(stuck.notes.join(' '), /No computer can be left without VMs or containers/)
	assert.equal(stuck.blocked, true)
})

test('keep important things up: guests that start on boot leave a laptop for an always-on computer', () => {
	const hosts = [host('server', {server: true}), host('laptop', {battery: true, onlineShare: 0.7}), host('desk', {onlineShare: 0.875})]
	const guests = [vm('home-assistant', 'laptop', {important: true}), vm('scratch', 'laptop'), ct('dns', 'desk', {important: true}), vm('vault', 'server', {important: true})]
	const plan = planPlacement('uptime', hosts, guests)
	assert.deepEqual(
		plan.moves.map((m) => [m.name, m.from, m.to]),
		[
			['home-assistant', 'laptop', 'server'],
			['dns', 'desk', 'server'],
		],
	)
	assert.equal(plan.moves[0].reason, 'home-assistant starts on boot, but Laptop has a battery and may sleep. Server is always on.')
	assert.equal(plan.moves[1].reason, 'dns starts on boot, but Desk was offline about 13% of the time it was watched. Server is always on.')
	const none = planPlacement('uptime', hosts, [vm('scratch', 'laptop')])
	assert.deepEqual(none.moves, [])
	assert.match(none.notes[0], /Nothing is set to start on boot/)
	const full = planPlacement('uptime', [host('server', {server: true, memUsedMb: 15000}), host('laptop', {battery: true})], [vm('ha', 'laptop', {important: true})])
	assert.deepEqual(full.moves, [])
	assert.match(full.notes.join(' '), /ha starts on boot, but no computer known to be always on has room for it/)
	assert.equal(full.blocked, true)
	assert.equal(none.blocked, true, 'nothing marked important: the note says what to do')
})

test('a few moves at a time, each guest once, and offline computers are named', () => {
	const hosts = [host('server', {server: true, memUsedMb: 15000, memTotalMb: 65536}), host('big', {memTotalMb: 131072, memUsedMb: 1000}), host('away', {online: false})]
	const guests = Array.from({length: 12}, (_, i) => vm(`vm${i}`, 'server', {memMb: 1200}))
	guests.push(vm('remote', 'away'))
	const plan = planPlacement('balance', hosts, guests)
	assert.ok(plan.moves.length <= 5)
	assert.equal(new Set(plan.moves.map((m) => m.id)).size, plan.moves.length)
	assert.ok(plan.moves.every((m) => m.to !== 'away' && m.from !== 'away'))
	assert.match(plan.notes.join(' '), /Left out because it’s offline: Away\./)
})

const GB = 1024 ** 3
test('the inventory comes from what MODC reads: 24-hour averages, connectors, sizes, and who may host', async () => {
	const {inventoryOf, sizeMb, onlineShare} = await import('../web/src/fleet/optimizeInventory.ts')
	assert.deepEqual([sizeMb('2GiB'), sizeMb('512MiB'), sizeMb('1GB'), sizeMb(''), sizeMb(null), sizeMb('lots')], [2048, 512, 1e9 / 1048576, null, null, null])
	const now = 1_000_000_000_000
	const every = (n, gapAt = -1) => Array.from({length: n}, (_, i) => ({at: now - (n - i) * 60_000 - (i < gapAt ? 6 * 3600_000 : 0), cpu: 20, memPct: 50, diskPct: 10}))
	assert.equal(onlineShare(every(1440), now, 0), 1, 'a reading a minute all day')
	assert.ok(Math.abs(onlineShare(every(1080, 540), now, 0) - 0.75) < 0.02, '6 hours missing in the middle')
	assert.equal(onlineShare(every(120), now, 0), null, 'only 2 hours of history (this server restarted): not known')
	assert.ok(onlineShare(every(480), now, 0) > 0.98, '8 hours, all answered: on the whole time it was watched')
	assert.equal(onlineShare([], now, 0), null)
	const {hosts, guests} = inventoryOf({
		now,
		server: {name: 'Box', arch: 'amd64', metrics: {cpu: 80, cores: 16, mem: {total: 32 * GB, used: 30 * GB}, disks: [{mount: '/', total: 1000 * GB, used: 400 * GB}]}},
		agents: [
			{id: 'aaaaaaaaaaaa', name: 'Laptop', online: true, enrolledAt: 0, allowed: {vms: true, containers: false}, on: {vms: true, containers: true}, info: {arch: 'x86_64'}, metrics: {cpu: 5, cores: 8, mem: {total: 16 * GB, used: 4 * GB}, disks: [{mount: '/', total: 500 * GB, used: 50 * GB}], batteries: [{}]}},
			{id: 'bbbbbbbbbbbb', name: 'web-vm', online: true, enrolledAt: 0, guestOf: '0000000a', allowed: {}, on: {}, info: null, metrics: {cpu: 50, cores: 4}},
		],
		machines: [
			{id: '0000000a', name: 'web', state: 'running', cores: 4, memoryMb: 8192, diskSizeGb: 40, onBoot: true, pending: true},
			{id: '0000000b', name: 'win', hostId: 'aaaaaaaaaaaa', state: 'installing', cores: 4, memoryGb: 8, diskSizeGb: 80},
		],
		containers: [{name: 'dns', status: 'running', job: null, memory: '1GiB', memoryUsedGiB: 0.25, disk: '10GiB', cpus: 2, autostart: true}],
		history: {server: [{at: now - 1000, cpu: 40, memPct: 75, diskPct: 50}, {at: now, cpu: 60, memPct: 85, diskPct: 50}]},
	})
	assert.deepEqual(
		hosts.map((h) => [h.id, h.vms, h.containers, h.battery, h.cpuPct, Math.round(h.memUsedMb)]),
		[
			['server', true, true, false, 50, 26214],
			['aaaaaaaaaaaa', true, false, true, 5, 4096],
		],
		'the VM’s own connector is not a computer to move to; Laptop allows VMs only; the server uses its 24-hour average',
	)
	assert.equal(hosts[0].diskUsedMb, 512000)
	assert.deepEqual(guests[0], {kind: 'vm', id: '0000000a', name: 'web', hostId: 'server', running: true, memMb: 8192, diskMb: 40960, cpuCores: 2, important: true, busy: false}, 'settings waiting for a restart don’t make it busy')
	assert.equal(guests[1].busy, true, 'installing')
	assert.equal(guests[1].memMb, 8192)
	assert.deepEqual(guests[2], {kind: 'container', id: 'dns', name: 'dns', hostId: 'server', running: true, memMb: 256, diskMb: 10240, cpuCores: null, important: true, busy: false})
})

test('every reason is true: never from a computer that isn’t busier, and room only off one that is getting full', () => {
	// Box is full; Mini is mostly free; Laptop is lightly used. After Plex goes to Mini (41%), moving
	// Home Assistant from Laptop (38%) to Mini would make Mini busier than Laptop was: not suggested.
	const hosts = [
		host('box', {server: true, memTotalMb: 32768, memUsedMb: 29696, cpuPct: 70, cores: 12}),
		host('mini', {memTotalMb: 32768, memUsedMb: 5120, cpuPct: 8}),
		host('laptop', {memTotalMb: 16384, memUsedMb: 6144, cpuPct: 4, battery: true}),
	]
	const guests = [vm('Plex', 'box', {memMb: 8192, cpuCores: null}), vm('Windows', 'box', {memMb: 8192, cpuCores: null}), vm('HA', 'laptop', {memMb: 2048, cpuCores: null})]
	const plan = planPlacement('balance', hosts, guests)
	assert.ok(plan.moves.length >= 1)
	assert.ok(plan.moves.every((m) => m.from === 'box'), JSON.stringify(plan.moves))
	for (const m of plan.moves) {
		const [, a, b] = /\((\d+)% memory\) than \w+ \((\d+)% memory\)/.exec(m.reason)
		assert.ok(Number(a) - Number(b) >= 10, m.reason)
	}
	// Room to grow leaves computers that aren't getting full alone, however uneven they are.
	assert.deepEqual(planPlacement('room', [host('a', {server: true, memUsedMb: 11000}), host('b', {memUsedMb: 0})], [vm('x', 'a', {memMb: 4096})]).moves, [])
})

test('no churn for crumbs, and the reason names what the move actually relieves', () => {
	const hosts = [host('box', {server: true, memUsedMb: 15000, cpuPct: 90}), host('mini', {memUsedMb: 1000, cpuPct: 5})]
	// 256 MB of 16 GB is under 3%: not worth a move, however uneven the two are.
	assert.deepEqual(planPlacement('balance', hosts, [ct('pihole', 'box', {memMb: 256, cpuCores: null})]).moves, [])
	// CPU is the fuller measure, but this VM's CPU isn't measured: the reason is about memory.
	const plan = planPlacement('balance', hosts, [vm('web', 'box', {memMb: 4096, cpuCores: null})])
	assert.match(plan.moves[0].reason, /^Box is busier \(92% memory\) than Mini \(6% memory\)\.$/)
})

test('Machines has Optimize for the owner; each suggestion opens Move with that computer chosen', async () => {
	const {readFile} = await import('node:fs/promises')
	const manager = await readFile(new URL('../web/src/fleet/MachineManager.tsx', import.meta.url), 'utf8')
	assert.match(manager, /const optimizeControl = owner \?/)
	assert.match(manager, /aria-label="Optimize where things run"/)
	const sheet = await readFile(new URL('../web/src/fleet/OptimizeSheet.tsx', import.meta.url), 'utf8')
	assert.match(sheet, /footer=\{plan\.notes\.length \? plan\.notes\.join\(' '\) : undefined\}/, 'notes in the shared footer')
	assert.match(sheet, /kind="vm" id=\{moving\.id\} name=\{moving\.name\} currentHostId=\{moving\.from\} suggestedHostId=\{moving\.to\} \/>/)
	assert.match(sheet, /kind="container" name=\{moving\.name\} currentHostId=\{moving\.from\} suggestedHostId=\{moving\.to\} \/>/)
	assert.match(sheet, /parked=\{!!moving\}/, 'Optimize waits under Move')
	const move = await readFile(new URL('../web/src/fleet/MoveGuestSheet.tsx', import.meta.url), 'utf8')
	assert.match(move, /if \(!picked\.current && props\.suggestedHostId && destinations\.some\(\(h\) => h\.id === props\.suggestedHostId\)\) return props\.suggestedHostId/, 'only a computer Move itself offers, until the person picks')
	assert.match(move, /picked\.current = true\n\s*setHostId\(host\.id\)/)
})

test('review: each failure the reviewer found stays fixed', async () => {
	// 2. The reason's measure is the one checked: no "busier (50% memory) than … (70% memory)".
	const odd = planPlacement('balance', [host('server', {server: true, memTotalMb: 8192, memUsedMb: 4096, cpuPct: 90, cores: 8}), host('big', {memTotalMb: 65536, memUsedMb: 45875, cpuPct: 10})], [vm('v', 'server', {memMb: 2048, cpuCores: null})])
	for (const m of odd.moves) {
		const [, a, b] = /\((\d+)% (?:memory|CPU)\) than \w+ \((\d+)%/.exec(m.reason)
		assert.ok(Number(a) > Number(b), m.reason)
	}
	assert.deepEqual(odd.moves, [], 'memory is lower on the server, and its CPU isn’t moved by a VM with no measured CPU')
	// 3. Trying moves leaves the numbers exactly as they were: a stopped VM larger than the measured disk.
	const hosts = [host('server', {server: true, memUsedMb: 14800, diskTotalMb: 300000, diskUsedMb: 60000}), host('a', {memUsedMb: 1000}), host('b', {memUsedMb: 1000}), host('c', {memUsedMb: 1000})]
	const drift = planPlacement('balance', hosts, [vm('off', 'server', {running: false, diskMb: 61440}), vm('on', 'server', {memMb: 4096})])
	const server = drift.hosts.find((h) => h.id === 'server')
	assert.ok(server.after.mem < server.before.mem, 'after reflects only the move made')
	assert.ok(Math.abs(server.before.mem - 14800 / 16384) < 1e-9)
	// 4. "Fewer" never frees a computer that just received a guest.
	const chain = planPlacement('fewer', [host('server', {server: true, memUsedMb: 2000}), host('a', {memUsedMb: 1000}), host('b', {memUsedMb: 3000})], [vm('x', 'a', {memMb: 512}), vm('y', 'b', {memMb: 8192})])
	const freed = new Set(chain.freed)
	for (const m of chain.moves) assert.ok(!freed.has(m.toName), `${m.name} went to ${m.toName}, which is said to be left empty`)
	// 5. A stopped guest that starts on boot isn't sent where it couldn't start.
	const tight = planPlacement('uptime', [host('server', {server: true, memTotalMb: 8192, memUsedMb: 6963}), host('laptop', {battery: true})], [vm('big', 'laptop', {running: false, memMb: 32768, important: true})])
	assert.deepEqual(tight.moves, [])
	const small = planPlacement('uptime', [host('server', {server: true, memTotalMb: 8192, memUsedMb: 6963}), host('laptop', {battery: true})], [vm('mid', 'laptop', {running: false, memMb: 2048, important: true})])
	assert.deepEqual(small.moves, [], 'it would fit while off, but not once it starts')
	// And never, for any goal, a guest bigger than where it would go.
	assert.deepEqual(planPlacement('fewer', [host('server', {server: true, memTotalMb: 8192, memUsedMb: 1000}), host('laptop')], [vm('huge', 'laptop', {running: false, memMb: 16384})]).moves, [])
	// 1. History that starts after a restart doesn't make a computer look offline.
	const {onlineShare} = await import('../web/src/fleet/optimizeInventory.ts')
	const now = 2_000_000_000_000
	const since = Array.from({length: 120}, (_, i) => ({at: now - (120 - i) * 60_000, cpu: 1, memPct: 1, diskPct: 1}))
	assert.equal(onlineShare(since, now, 0), null)
})

test('a suggestion shows Moved only once it really is, and Moving while a container is copied', async () => {
	const {moveStatus, loadLines} = await import('../web/src/fleet/optimizeView.ts')
	assert.deepEqual(loadLines({mem: 0.91, cpu: null}, {mem: 0.655, cpu: null}), ['Memory 91% → 66%'])
	assert.deepEqual(loadLines({mem: null, cpu: null}, {mem: null, cpu: null}), ['–'])
	const m = {kind: 'container', id: 'dns', name: 'dns', from: 'server', to: 'aaaaaaaaaaaa'}
	assert.equal(moveStatus(m, [], [{name: 'dns', job: null}]), 'todo')
	assert.equal(moveStatus(m, [], [{name: 'dns', job: null}], true), 'moving', 'started from Optimize')
	assert.equal(moveStatus(m, [], [{name: 'dns', job: 'Copying'}]), 'moving', 'a job on it')
	assert.equal(moveStatus(m, [], [{name: 'dns', job: null}, {name: 'dns', hostId: 'aaaaaaaaaaaa', job: null}]), 'todo', 'on both: not done yet')
	assert.equal(moveStatus(m, [], [{name: 'dns', hostId: 'aaaaaaaaaaaa', job: null}]), 'moved')
	const v = {kind: 'vm', id: '0000000a', name: 'web', from: 'aaaaaaaaaaaa', to: 'server'}
	assert.equal(moveStatus(v, [], []), 'todo', 'a VM missing from the list isn’t moved')
	assert.equal(moveStatus(v, [{id: '0000000a', hostId: 'aaaaaaaaaaaa', pending: true}], []), 'todo', 'pending isn’t moving')
	assert.equal(moveStatus(v, [{id: '0000000a'}], []), 'moved')
	assert.equal(moveStatus(v, [{id: '0000000a', hostId: 'aaaaaaaaaaaa'}], [], true), 'moving')
	assert.equal(moveStatus(v, [{id: '0000000a'}], [], true), 'moved', 'done wins over started')
})

test('a computer holding a guest with no known memory says so, instead of a vague no', () => {
	const plan = planPlacement('fewer', [host('server', {server: true}), host('laptop')], [ct('scratch', 'laptop', {running: false, memMb: null})])
	assert.deepEqual(plan.moves, [])
	assert.match(plan.notes.join(' '), /Laptop can’t be planned: scratch has no memory size known\. Give it a memory limit, or start it so it’s measured\./)
})

test('Optimize leaves a move it started alone until it shows done', async () => {
	const {readFile} = await import('node:fs/promises')
	const sheet = await readFile(new URL('../web/src/fleet/OptimizeSheet.tsx', import.meta.url), 'utf8')
	assert.match(sheet, /onStarted=\{\(\) => setStarted\(\(s\) => new Set\(s\)\.add\(moveKey\(moving\)\)\)\}/)
	assert.match(sheet, /going\.has\(`\$\{g\.hostId\}:\$\{g\.id\}`\) \? \{\.\.\.g, busy: true\} : g/)
	const move = await readFile(new URL('../web/src/fleet/MoveGuestSheet.tsx', import.meta.url), 'utf8')
	assert.match(move, /toast\(`\$\{props\.name\} is moving`\)\n\s*if \(hostId\) props\.onStarted\?\.\(hostId\)/, 'only after the move was accepted')
})
