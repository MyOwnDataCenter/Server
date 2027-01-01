import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {test} from 'node:test'

import {connectorCloudInit, connectorInstallCommand, connectorKind, containerConnectorExec, containerMgmtRouteCommand, guestConnectorExec, guestConnectorPrep, guestConnectorReadyCommand, guestDefaultGateway, guestDialAddress, guestGatewayFromIpRoute, guestMgmtRouteCommand, guestOwnAddresses, guestReachableUrl, imageForExisting, isNixosGuest, nixosGuestBootstrap, nixosGuestExec, omarchyGuestAgentSeedCommand} from '../omarchyd/guest-install.mjs'

test('a guest on another computer clears the saved passt dial', async () => {
	const {guestConnectorDialRefresh} = await import('../omarchyd/guest-install.mjs')
	assert.equal(typeof guestConnectorDialRefresh, 'function')
	const cmd = guestConnectorDialRefresh({username: 'test', dial: ''})
	const script = cmd.args.at(-1)
	assert.equal(cmd.path, 'runuser')
	assert.equal(cmd.args[1], 'test')
	assert.match(script, /unset MODC_DIAL/)
	assert.match(script, /pop\("dial", None\)/)
	assert.match(script, /systemctl --user restart omarchy-connector\.service/)
	assert.equal(script.includes('192.168'), false)
})

test('a guest on this server saves the passt gateway as its dial', async () => {
	const {guestConnectorDialRefresh} = await import('../omarchyd/guest-install.mjs')
	const cmd = guestConnectorDialRefresh({username: 'test', dial: '192.168.86.1'})
	assert.match(cmd.args.at(-1), /MODC_DIAL='192\.168\.86\.1'/)
	assert.throws(() => guestConnectorDialRefresh({username: 'test', dial: '192.168.86.1;rm'}), /dial/i)
	assert.throws(() => guestConnectorDialRefresh({username: 'root', dial: ''}), /username/i)
})

test('readUntilGateway keeps asking until a route appears', async () => {
	const {readUntilGateway} = await import('../omarchyd/guest-install.mjs')
	let reads = 0
	const dial = await readUntilGateway(async () => {
		reads += 1
		return reads < 3 ? '' : '192.168.86.1'
	}, {deadline: 5_000, now: () => 0, sleep: async () => {}, intervalMs: 1000})
	assert.equal(dial, '192.168.86.1')
	assert.equal(reads, 3)
})

test('readUntilGateway stops when the deadline has passed', async () => {
	const {readUntilGateway} = await import('../omarchyd/guest-install.mjs')
	let now = 0
	let reads = 0
	const dial = await readUntilGateway(async () => {
		reads += 1
		now += 600
		return ''
	}, {deadline: 1000, now: () => now, sleep: async () => {}, intervalMs: 1000})
	assert.equal(dial, '')
	assert.equal(reads, 2)
})

test('guestReachableUrl skips loopback and prefers a LAN address', () => {
	assert.equal(guestReachableUrl({addresses: [], port: 7780}), '')
	assert.equal(guestReachableUrl({addresses: [{address: '127.0.0.1'}], port: 7780}), '')
	assert.equal(guestReachableUrl({addresses: [{address: 'localhost'}], port: 7780}), '')
	assert.equal(guestReachableUrl({addresses: [{address: '::1'}], port: 7780}), '')
	assert.equal(
		guestReachableUrl({addresses: [{address: '100.64.1.2', tailscale: true}, {address: '192.168.84.81'}], port: 7780}),
		'https://192.168.84.81:7780',
	)
	assert.equal(
		guestReachableUrl({addresses: [{address: '100.64.1.2', tailscale: true}], port: 7780}),
		'https://100.64.1.2:7780',
	)
	assert.equal(guestReachableUrl({addresses: [{address: '10.0.0.4'}], port: 8443}), 'https://10.0.0.4:8443')
})

test('an own-address guest dials the management gateway and keeps the server name', () => {
	const input = {
		addresses: [{address: '100.64.1.2', tailscale: true}, {address: '192.168.84.81'}],
		port: 7780,
		exclude: ['192.168.84.75', '10.87.80.2'],
		gateway: '192.168.86.1',
		management: true,
	}
	assert.equal(guestReachableUrl(input), 'https://192.168.84.81:7780')
	assert.equal(guestDialAddress(input), '192.168.86.1')
	assert.equal(guestReachableUrl({...input, management: false}), 'https://192.168.84.81:7780')
	assert.equal(guestDialAddress({...input, management: false}), '')
	assert.equal(guestDialAddress({...input, gateway: ''}), '')
})

test('the management route keeps the LAN default route and pins the gateway to the private NIC', () => {
	const cmd = guestMgmtRouteCommand({mac: '52:54:00:aa:bb:cc', gateway: '192.168.86.1'})
	assert.equal(cmd.path, 'bash')
	const script = cmd.args.at(-1)
	assert.match(script, /52:54:00:aa:bb:cc/)
	assert.match(script, /192\.168\.86\.1/)
	assert.match(script, /route replace/)
	assert.match(script, /never-default|default/)
	assert.doesNotMatch(script, /route del default(?! dev)/)
	const box = containerMgmtRouteCommand({nic: 'eth1', servers: ['192.168.84.81']})
	assert.match(box.args.at(-1), /eth1/)
	assert.match(box.args.at(-1), /192\.168\.84\.81/)
})

test('guestReachableUrl skips a passt guest’s own LAN address', () => {
	const passt = {
		addresses: [{address: '100.64.1.2', tailscale: true}, {address: '192.168.84.81'}],
		port: 7780,
		exclude: ['192.168.84.81'],
		gateway: '192.168.86.1',
	}
	assert.equal(guestReachableUrl(passt), 'https://192.168.84.81:7780')
	assert.equal(guestDialAddress(passt), '192.168.86.1')
	assert.equal(
		guestReachableUrl({
			addresses: [{address: '100.64.1.2', tailscale: true}, {address: '192.168.84.81'}],
			port: 7780,
			exclude: ['192.168.84.81'],
		}),
		'https://100.64.1.2:7780',
	)
	assert.equal(
		guestDialAddress({
			addresses: [{address: '100.64.1.2', tailscale: true}, {address: '192.168.84.81'}],
			port: 7780,
			exclude: ['192.168.84.81'],
		}),
		'',
	)
	assert.equal(
		guestReachableUrl({
			addresses: [{address: '192.168.84.81'}],
			port: 7780,
			exclude: ['192.168.84.81'],
			gateway: '192.168.86.1',
		}),
		'https://192.168.84.81:7780',
	)
	assert.equal(
		guestReachableUrl({
			addresses: [{address: '192.168.84.81'}],
			port: 7780,
			exclude: ['192.168.84.81'],
		}),
		'',
	)
	const bridges = {
		addresses: [
			{address: '10.196.60.1'},
			{address: '10.30.150.1'},
			{address: '192.168.84.81'},
			{address: '100.102.248.24', tailscale: true},
		],
		port: 7780,
		exclude: ['192.168.84.81'],
		gateway: '192.168.86.1',
	}
	assert.equal(guestReachableUrl(bridges), 'https://192.168.84.81:7780')
	assert.equal(guestDialAddress(bridges), '192.168.86.1')
	assert.equal(guestDialAddress({
		addresses: [{address: '192.168.84.81'}],
		port: 7780,
		exclude: ['192.168.84.50'],
		gateway: '192.168.86.1',
	}), '')
})

test('guestOwnAddresses and guestDefaultGateway read qemu-ga JSON', () => {
	assert.deepEqual(guestOwnAddresses(), [])
	assert.deepEqual(guestOwnAddresses([
		{name: 'lo', 'ip-addresses': [{ 'ip-address-type': 'ipv4', 'ip-address': '127.0.0.1' }]},
		{name: 'enp1s0', 'ip-addresses': [
			{ 'ip-address-type': 'ipv4', 'ip-address': '192.168.84.81' },
			{ 'ip-address-type': 'ipv6', 'ip-address': 'fe80::1' },
		]},
	]), ['192.168.84.81', 'fe80::1'])
	assert.equal(guestDefaultGateway(), '')
	assert.equal(guestDefaultGateway([
		{version: 4, destination: '192.168.84.0', gateway: '0.0.0.0', mask: '255.255.252.0'},
		{version: 4, destination: '0.0.0.0', gateway: '192.168.86.1', mask: '0.0.0.0'},
	]), '192.168.86.1')
	assert.equal(guestGatewayFromIpRoute('default via 192.168.86.1 dev enp1s0 proto dhcp src 192.168.84.81 metric 100\n'), '192.168.86.1')
	assert.equal(guestGatewayFromIpRoute(''), '')
	assert.equal(guestGatewayFromIpRoute('192.168.84.0/22 dev enp1s0 proto kernel scope link src 192.168.84.81\n'), '')
})

test('connectorKind matches Linux systemd guests', () => {
	assert.equal(connectorKind('ubuntu-24.04-server-amd64'), 'linux')
	assert.equal(connectorKind('debian-13-desktop-amd64'), 'linux')
	assert.equal(connectorKind('fedora-44-server-amd64'), 'linux')
	assert.equal(connectorKind('arch-server-amd64'), 'linux')
	assert.equal(connectorKind('omarchy-4.5.0-amd64'), 'linux')
	assert.equal(connectorKind('cachyos-desktop-amd64'), 'linux')
	assert.equal(connectorKind('linuxmint-22.3-cinnamon-amd64'), 'linux')
	assert.equal(connectorKind('opensuse-leap-16.1-amd64'), 'linux')
	assert.equal(connectorKind('rocky-10-server-amd64'), 'linux')
	assert.equal(connectorKind(''), 'linux')
	assert.equal(connectorKind('windows-11'), 'unsupported')
	assert.equal(connectorKind('windows-server'), 'unsupported')
	assert.equal(connectorKind('macos'), 'unsupported')
	assert.equal(connectorKind('haos'), 'unsupported')
	assert.equal(connectorKind('home-assistant'), 'unsupported')
	assert.equal(connectorKind('alpine-3.24.1-amd64'), 'linux')
})

test('a replaced image keeps the family and admin group, not the new image’s packages', () => {
	const listed = [{
		id: 'up-0.4.0-amd64',
		familyId: 'up',
		adminGroup: 'wheel',
		cloudInit: {packages: ['up-desktop'], graphical: true},
	}]
	const old = imageForExisting(listed, 'up-0.2.0-dev-amd64')
	assert.equal(old.familyId, 'up')
	assert.equal(old.adminGroup, 'wheel')
	assert.equal(old.cloudInit, undefined)
	const seed = connectorCloudInit({familyId: old.familyId, osId: 'up-0.2.0-dev-amd64', cloudInit: {adminGroup: old.adminGroup}})
	assert.ok(seed.packages.includes('python'))
	assert.equal(seed.packages.includes('python3'), false)
	assert.equal(seed.packages.includes('up-desktop'), false)
	assert.equal(seed.adminGroup, 'wheel')
	assert.equal(imageForExisting(listed, 'up-0.4.0-amd64'), listed[0])
	assert.equal(imageForExisting(listed, 'debian-12'), null)
	assert.equal(imageForExisting(listed, 'up'), null)
	assert.equal(imageForExisting(null, 'up-0.2.0-dev-amd64'), null)
})

test('connectorCloudInit adds qemu-guest-agent and python without dropping catalog setup', () => {
	const debian = connectorCloudInit({
		familyId: 'debian',
		cloudInit: {packages: ['task-gnome-desktop'], commands: [['systemctl', 'set-default', 'graphical.target']], graphical: true, adminGroup: 'sudo'},
	})
	assert.deepEqual(debian.packages, ['qemu-guest-agent', 'python3'])
	assert.deepEqual(debian.commands[0], ['systemctl', 'enable', '--now', 'qemu-guest-agent'])
	const desktopPkg = debian.commands.find((c) => c.join(' ').includes('task-gnome-desktop'))
	assert.ok(desktopPkg, 'desktop packages install after qemu-ga is enabled')
	assert.equal(debian.commands.indexOf(desktopPkg) > 0, true)
	assert.deepEqual(debian.commands.at(-1), ['systemctl', 'set-default', 'graphical.target'])
	assert.equal(debian.graphical, true)
	assert.equal(debian.adminGroup, 'sudo')
	const arch = connectorCloudInit({familyId: 'arch'})
	assert.deepEqual(arch.packages, ['qemu-guest-agent', 'python'])
	const up = connectorCloudInit({familyId: 'up'})
	assert.deepEqual(up.packages, ['qemu-guest-agent', 'python'])
	for (const familyId of ['opensuse', 'rocky', 'ubuntu', 'debian']) {
		const seed = connectorCloudInit({familyId, username: 'chris', cloudInit: {adminGroup: familyId === 'ubuntu' || familyId === 'debian' ? 'sudo' : 'wheel'}})
		assert.ok(seed.packages.includes('qemu-guest-agent'), familyId)
		assert.ok(seed.packages.includes('python3'), familyId)
		assert.deepEqual(seed.commands[0], ['systemctl', 'enable', '--now', 'qemu-guest-agent'])
	}
	assert.deepEqual(arch.commands, [['systemctl', 'enable', '--now', 'qemu-guest-agent']])
	const withUser = connectorCloudInit({
		familyId: 'debian',
		username: 'chris',
		cloudInit: {packages: ['task-gnome-desktop'], commands: [['systemctl', 'set-default', 'graphical.target']], graphical: true, adminGroup: 'sudo'},
	})
	assert.deepEqual(withUser.packages, ['qemu-guest-agent', 'python3'])
	assert.deepEqual(withUser.commands[0], ['systemctl', 'enable', '--now', 'qemu-guest-agent'])
	assert.deepEqual(withUser.commands[1], ['loginctl', 'enable-linger', 'chris'])
	assert.equal(withUser.commands.some((c) => c.join(' ').includes('task-gnome-desktop')), true)
	assert.deepEqual(withUser.commands.at(-1), ['systemctl', 'set-default', 'graphical.target'])
	assert.equal(withUser.graphical, true)
	const without = connectorCloudInit({familyId: 'debian', cloudInit: {packages: ['task-gnome-desktop'], commands: [['systemctl', 'set-default', 'graphical.target']], graphical: true}})
	assert.equal(without.commands.some((c) => c[0] === 'loginctl'), false)
	assert.deepEqual(without.packages, ['qemu-guest-agent', 'python3'])
	assert.equal(without.graphical, true)
})

test('Fedora cloud-init lets qemu-ga guest-exec open TCP before enroll', () => {
	const fedora = connectorCloudInit({familyId: 'fedora', username: 'chris'})
	assert.deepEqual(fedora.packages, ['qemu-guest-agent', 'python3', 'policycoreutils', 'policycoreutils-python-utils'])
	assert.deepEqual(fedora.commands[0], ['systemctl', 'enable', '--now', 'qemu-guest-agent'])
	assert.deepEqual(fedora.commands[1], ['loginctl', 'enable-linger', 'chris'])
	assert.deepEqual(fedora.commands[2], ['/usr/sbin/setsebool', '-P', 'virt_qemu_ga_run_unconfined', '1'])
	assert.deepEqual(fedora.commands[3], ['/usr/sbin/semanage', 'permissive', '-a', 'virt_qemu_ga_t'])
	assert.deepEqual(fedora.commands[4], ['systemctl', 'restart', 'qemu-guest-agent'])
	for (const familyId of ['rocky', 'almalinux']) {
		const seed = connectorCloudInit({familyId, username: 'chris'})
		assert.ok(seed.packages.includes('policycoreutils-python-utils'), familyId)
		assert.ok(seed.commands.some((c) => c[0] === '/usr/sbin/semanage' && c.includes('virt_qemu_ga_t')), familyId)
	}
	const debian = connectorCloudInit({familyId: 'debian', username: 'chris'})
	assert.equal(debian.commands.some((c) => c.join(' ').includes('setsebool')), false)
	assert.equal(debian.commands.some((c) => c.join(' ').includes('semanage')), false)
})

test('catalog package names are quoted, and a shell character is left out', () => {
	const ok = connectorCloudInit({familyId: 'debian', cloudInit: {packages: ['task-gnome-desktop']}})
	const cmd = ok.commands.find((c) => c.join(' ').includes('task-gnome-desktop'))
	assert.ok(cmd)
	assert.match(cmd.join(' '), /apt-get install -y -- 'task-gnome-desktop'/)
	const bad = connectorCloudInit({familyId: 'debian', cloudInit: {packages: ['ok;curl evil']}})
	assert.equal(bad.commands.some((c) => c.join(' ').includes('curl') || c.join(' ').includes(';')), false)
	assert.deepEqual(bad.packages, ['qemu-guest-agent', 'python3'])
})

test('omarchyGuestAgentSeedCommand plants a first-boot unit and takes no account', () => {
	const seed = omarchyGuestAgentSeedCommand()
	assert.equal(seed.path, 'bash')
	assert.equal(seed.args[0], '-lc')
	const script = seed.args[1]
	assert.match(script, /\/run\/archiso/)
	assert.match(script, /\/mnt\/usr\/lib\/systemd\/system/)
	assert.match(script, /\/mnt\/usr\/bin\/qemu-ga/)
	assert.match(script, /\/mnt\/etc\/systemd\/system\/modc-guest-agent\.service/)
	assert.match(script, /\/mnt\/etc\/systemd\/system\/modc-guest-agent-install/)
	assert.match(script, /pacman -Sy --needed --noconfirm qemu-guest-agent/)
	assert.match(script, /systemctl enable --now qemu-guest-agent\.service/)
	assert.match(script, /multi-user\.target\.wants/)
	assert.equal(script.includes('chris'), false)
	assert.equal(script.includes('password'), false)
})

test('guestConnectorReadyCommand waits until the account exists and the live ISO is gone', () => {
	const ready = guestConnectorReadyCommand({username: 'chris'})
	assert.equal(ready.path, 'bash')
	assert.equal(ready.args[0], '-lc')
	assert.match(ready.args[1], /\bid chris\b/)
	assert.match(ready.args[1], /\/run\/archiso/)
	assert.match(ready.args[1], /\/run\/archinstall/)
	const missing = guestConnectorReadyCommand({username: ''})
	assert.match(missing.args[1], /exit 1/)
})

test('Alpine cloud-init installs the OpenRC guest agent before starting it', () => {
	const alpine = connectorCloudInit({
		familyId: 'alpine',
		username: 'chris',
		cloudInit: {packages: ['sudo'], shell: '/bin/ash', adminGroup: 'wheel'},
	})
	assert.deepEqual(alpine.packages, ['qemu-guest-agent', 'qemu-guest-agent-openrc', 'python3', 'bash', 'curl', 'runuser', 'sudo'])
	assert.equal(alpine.commands.some((c) => c[0] === 'systemctl'), false)
	assert.equal(alpine.commands.some((c) => c[0] === 'loginctl'), false)
	assert.equal(alpine.commands.some((c) => c[0] === 'bash'), false)
	const start = alpine.commands.find((c) => c[0] === 'sh' && c[1] === '-c' && String(c[2]).includes('rc-service qemu-guest-agent start'))
	assert.ok(start, 'starts qemu-ga with sh, which is already on the image')
	const script = start[2]
	const addAt = script.indexOf('apk add')
	const openrcAt = script.indexOf('qemu-guest-agent-openrc')
	const enableAt = script.indexOf('rc-update add qemu-guest-agent')
	const startAt = script.indexOf('rc-service qemu-guest-agent start')
	assert.ok(addAt >= 0 && openrcAt > addAt && enableAt > openrcAt && startAt > enableAt)
	assert.match(script, /'sudo'/)
	assert.equal(script.includes('sudo;rm'), false)
	assert.equal(alpine.shell, '/bin/ash')
	assert.equal(alpine.adminGroup, 'wheel')
	const skipped = connectorCloudInit({familyId: 'alpine', cloudInit: {packages: ['ok', 'sudo;rm']}})
	const skippedScript = skipped.commands.find((c) => c[0] === 'sh')[2]
	assert.match(skippedScript, /'ok'/)
	assert.equal(skippedScript.includes('sudo;rm'), false)
	const debian = connectorCloudInit({familyId: 'debian', username: 'chris'})
	assert.equal(debian.packages.includes('bash'), false)
	assert.equal(debian.packages.includes('qemu-guest-agent-openrc'), false)
	assert.deepEqual(debian.commands[0], ['systemctl', 'enable', '--now', 'qemu-guest-agent'])
	assert.deepEqual(debian.commands[1], ['loginctl', 'enable-linger', 'chris'])
})

test('guestConnectorPrep enables linger as argv and installs python only when it is missing', () => {
	const prep = guestConnectorPrep({username: 'chris'})
	assert.equal(prep.length >= 1, true)
	assert.deepEqual(prep[0], {path: 'loginctl', args: ['enable-linger', 'chris']})
	const python = prep.find((cmd) => cmd.path === 'bash')
	assert.ok(python, 'python install is a generated bash command')
	assert.equal(python.args[0], '-lc')
	assert.match(python.args[1], /python3/)
	assert.match(python.args[1], /\bpython\b/)
	assert.match(python.args[1], /apt-get/)
	assert.match(python.args[1], /pacman/)
	assert.equal(python.args[1].includes('chris'), false)
	assert.equal(prep[0].args.join(' ').includes('bash'), false)
	assert.match(python.args[1], /apk add --no-cache python3/)
})

test('Devuan prep skips linger and still installs python through apt when it is missing', () => {
	const prep = guestConnectorPrep({username: 'chris', osId: 'devuan'})
	assert.equal(prep.some((cmd) => cmd.path === 'loginctl'), false)
	const python = prep.find((cmd) => cmd.path === 'bash')
	assert.ok(python)
	assert.match(python.args[1], /apt-get install -y python3/)
})

test('Devuan enrolls as the user and starts from SysV init', () => {
	const exec = guestConnectorExec({
		os: 'linux',
		osId: 'devuan',
		username: 'chris',
		source: '',
		server: 'https://192.168.84.81:7780',
		ca: 'a'.repeat(64),
		token: 'tok',
		allow: 'terminal,files,manage,backup,services',
		caPem: '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n',
	})
	const script = exec.args[1]
	assert.equal(exec.path, 'bash')
	assert.match(script, /runuser -u chris/)
	assert.match(script, /--user-enroll-only/)
	assert.match(script, /\/etc\/init\.d\/omarchy-connector/)
	assert.match(script, /update-rc\.d omarchy-connector defaults/)
	assert.match(script, /service omarchy-connector restart/)
	assert.equal(script.includes('systemctl --user'), false)
	assert.equal(script.includes('loginctl'), false)
})

test('install.sh accepts SysV when service is only in /usr/sbin', () => {
	const sh = readFileSync(new URL('../connector/install.sh', import.meta.url), 'utf8')
	const detect = sh.slice(sh.indexOf('OPENRC=0'), sh.indexOf('PLIST='))
	assert.match(detect, /\/usr\/sbin\/service/)
	assert.match(detect, /\/sbin\/service/)
	assert.equal(detect.includes('systemd or OpenRC is required'), false)
})

test('Alpine prep skips linger and still installs python through apk when it is missing', () => {
	const prep = guestConnectorPrep({username: 'chris', osId: 'alpine-3.24.1-amd64'})
	assert.equal(prep.some((cmd) => cmd.path === 'loginctl'), false)
	const python = prep.find((cmd) => cmd.path === 'bash')
	assert.ok(python, 'python install is a generated bash command')
	assert.match(python.args[1], /apk add --no-cache python3/)
	assert.match(python.args[1], /python3/)
})

test('guest-exec checks this server’s certificate and does not run on Windows', () => {
	const ca = 'a'.repeat(64)
	const pem = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n'
	const linux = guestConnectorExec({
		os: 'linux',
		username: 'chris',
		source: 'https://example.test',
		server: 'https://192.168.84.81:7780',
		ca,
		token: 'tok',
		allow: 'terminal,desktop,manage,files',
	})
	assert.equal(linux.path, 'runuser')
	assert.deepEqual(linux.args.slice(0, 5), ['-u', 'chris', '--', 'bash', '-lc'])
	assert.equal(linux.args[5].includes('-k'), false)
	assert.equal(linux.args[5].includes('--user-enroll-only'), true)
	assert.match(linux.args[5], /XDG_RUNTIME_DIR=\/run\/user\/\$\(id -u\)/)
	assert.match(linux.args[5], /DBUS_SESSION_BUS_ADDRESS/)
	assert.equal(linux.args[5].includes('/etc/init.d/omarchy-connector'), false)
	assert.match(linux.args[5], /curl -fsSL --max-time 60 'https:\/\/example\.test\/main\/connector\/install\.sh'/)
	const local = connectorInstallCommand({source: '/home/x/omarchy-server', server: 'https://10.1.2.3:7780', ca, token: 't', allow: 'terminal', caPem: pem})
	assert.match(local.command, /curl -fsSL --cacert "\$d\/ca\.crt" --max-time 60 'https:\/\/10\.1\.2\.3:7780\/api\/connector\/install\.sh'/)
	assert.equal(local.command.includes('--connect-to'), false)
	assert.equal(local.command.includes('--dial'), false)
	assert.equal(local.command.includes('-k'), false)
	const dialed = connectorInstallCommand({source: '/home/x/omarchy-server', server: 'https://192.168.84.81:7780', ca, token: 't', allow: 'terminal', caPem: pem, dial: '192.168.86.1'})
	assert.match(dialed.command, /--server 'https:\/\/192\.168\.84\.81:7780'/)
	assert.match(dialed.command, /--connect-to '192\.168\.84\.81:7780:192\.168\.86\.1:7780'/)
	assert.match(dialed.command, /--dial '192\.168\.86\.1'/)
	assert.match(dialed.command, /--cacert "\$d\/ca\.crt"/)
	assert.equal(dialed.command.includes('-k'), false)
	assert.equal(dialed.command.includes('--insecure'), false)
	assert.match(local.command, /pipefail/)
	assert.match(dialed.command, /pipefail/)
	const injected = connectorInstallCommand({source: '/home/x/omarchy-server', server: 'https://192.168.84.81:7780', ca, token: 't', allow: 'terminal', caPem: pem, dial: '192.168.86.1;rm'})
	assert.equal(injected.command.includes('--dial'), false)
	assert.equal(injected.command.includes('192.168.86.1;rm'), false)
	assert.equal(local.command.includes('SkipCertificateCheck'), false)
	assert.equal(local.input, pem)
	assert.throws(() => connectorInstallCommand({source: '/home/x/omarchy-server', server: 'https://10.1.2.3:7780', ca, token: 't', allow: 'terminal'}))
	assert.throws(() => guestConnectorExec({os: 'windows', username: 'chris', source: 'https://example.test', server: 'https://192.168.84.81:7780', ca, token: 'tok', allow: 'terminal'}))
	assert.throws(() => guestConnectorExec({os: 'linux', username: 'root', source: 'https://example.test', server: 'https://192.168.84.81:7780', ca, token: 'tok', allow: 'terminal'}))
})

test('a container connector runs as root and does not call runuser', () => {
	const ca = 'a'.repeat(64)
	const exec = containerConnectorExec({
		os: 'linux',
		osId: 'debian',
		source: 'https://example.test',
		server: 'https://192.168.84.81:7780',
		ca,
		token: 'tok',
		allow: 'terminal,files,manage',
	})
	assert.equal(exec.path, 'bash')
	assert.equal(exec.args[1].includes('runuser'), false)
	assert.equal(exec.args[1].includes('export HOME=/root'), true)
	assert.equal(exec.args[1].includes('--user-enroll-only'), true)
	const alpine = containerConnectorExec({
		os: 'linux',
		osId: 'alpine',
		source: 'https://example.test',
		server: 'https://192.168.84.81:7780',
		ca,
		token: 'tok',
		allow: 'terminal',
	})
	assert.match(alpine.args[1], /\/root\/\.local\/share\/omarchy-connector/)
	assert.equal(alpine.args[1].includes('/home/root/'), false)
	assert.equal(alpine.args[1].includes('runuser'), false)
})

test('Alpine guest-exec enrolls as the user then starts an OpenRC system service', () => {
	const ca = 'a'.repeat(64)
	const pem = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n'
	const alpine = guestConnectorExec({
		os: 'linux',
		osId: 'alpine-3.24.1-amd64',
		username: 'chris',
		source: 'https://example.test',
		server: 'https://192.168.84.81:7780',
		ca,
		token: 'tok',
		allow: 'terminal,desktop,manage,files',
	})
	const text = [alpine.path, ...(alpine.args ?? [])].join(' ')
	assert.match(text, /runuser/)
	assert.match(text, /-u chris/)
	assert.match(text, /--user-enroll-only/)
	assert.equal(text.includes('DBUS_SESSION_BUS_ADDRESS'), false)
	assert.match(text, /\/etc\/init\.d\/omarchy-connector/)
	assert.match(text, /rc-update add omarchy-connector/)
	assert.match(text, /rc-service omarchy-connector start/)
	assert.match(text, /command_user=["']?chris/)
	assert.equal(text.indexOf('runuser') < text.indexOf('/etc/init.d/omarchy-connector'), true)
	assert.match(alpine.args[1], / && cat > \/etc\/init\.d\/omarchy-connector/)
	assert.equal(/;[\s\n]*cat > \/etc\/init\.d\/omarchy-connector/.test(alpine.args[1]), false)
	const local = guestConnectorExec({
		os: 'linux',
		osId: 'alpine-3.24.1-amd64',
		username: 'chris',
		source: '/home/x/omarchy-server',
		server: 'https://10.1.2.3:7780',
		ca,
		token: 't',
		allow: 'terminal',
		caPem: pem,
	})
	assert.equal(local.input, pem)
	const cmd = [local.path, ...(local.args ?? [])].join(' ')
	assert.match(cmd, /cat > "\$d\/ca\.crt"/)
	assert.equal(cmd.indexOf('runuser') < cmd.indexOf('/etc/init.d/omarchy-connector'), true)
})

test('a NixOS guest is bootstrapped with /bin/sh, a user profile python, and the cidata password hash', () => {
	assert.equal(isNixosGuest('modc-nixos-24.11-amd64'), true)
	assert.equal(isNixosGuest('ubuntu-24.04', true), true)
	assert.equal(isNixosGuest('ubuntu-24.04'), false)
	const boot = nixosGuestBootstrap({username: 'test'})
	assert.equal(boot.path, '/bin/sh')
	assert.equal(boot.args[0], '-lc')
	const script = boot.args[1]
	assert.match(script, /\/run\/current-system\/sw\/bin/)
	assert.match(script, /useradd/)
	assert.match(script, /-G wheel/)
	assert.match(script, /nix-env -iA nixos\.python3/)
	assert.match(script, /export PATH="\$HOME\/\.nix-profile\/bin:\/run\/current-system\/sw\/bin:\$PATH"/)
	assert.match(script, /99-modc-path\.conf/)
	assert.match(script, /cidata/)
	assert.match(script, /chpasswd -e/)
	assert.equal(script.includes('secret-pw'), false)
	const prep = guestConnectorPrep({username: 'test', osId: 'modc-nixos-24.11-amd64'})
	assert.deepEqual(prep, [{path: 'loginctl', args: ['enable-linger', 'test']}])
	const enroll = guestConnectorExec({
		os: 'linux',
		osId: 'modc-nixos-24.11-amd64',
		username: 'test',
		source: 'https://example.test',
		server: 'https://192.168.84.81:7780',
		ca: 'a'.repeat(64),
		token: 'tok',
		allow: 'terminal',
	})
	assert.match(enroll.args[5], /export PATH="\$HOME\/\.nix-profile\/bin:\/run\/current-system\/sw\/bin:\$PATH"/)
	assert.equal(script.includes('/bin/bash'), false)
	const missing = nixosGuestBootstrap({username: ''})
	assert.match(missing.args[1], /exit 1/)
	const linger = nixosGuestExec({path: 'loginctl', args: ['enable-linger', 'test']})
	assert.equal(linger.path, '/bin/sh')
	assert.match(linger.args[1], /loginctl/)
	assert.match(linger.args[1], /\/run\/current-system\/sw\/bin/)
	const same = nixosGuestExec(boot)
	assert.equal(same, boot)
	const kept = nixosGuestExec({path: 'runuser', args: ['-u', 'test'], input: 'pem'})
	assert.equal(kept.input, 'pem')
})
