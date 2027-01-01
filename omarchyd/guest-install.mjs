
const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost'])
const HTTPS_BASE = /^https:\/\/[^/?#\s]+/i

export const GUEST_PAIR_TTL = 6 * 60 * 60_000
export const LINUX_CONNECTOR_ALLOW = ['terminal', 'desktop', 'manage', 'files']

function skipSet(exclude) {
	const skip = new Set(LOOPBACK)
	for (const value of Array.isArray(exclude) ? exclude : []) {
		const address = String(value ?? '').trim().toLowerCase()
		if (address) skip.add(address)
	}
	return skip
}

function httpsUrl(host, port) {
	const address = String(host ?? '').trim()
	if (!address) return ''
	return address.includes(':') ? `https://[${address}]:${port}` : `https://${address}:${port}`
}

function ipv4(value) {
	const text = String(value ?? '').trim()
	if (!/^(\d{1,3}\.){3}\d{1,3}$/.test(text)) return ''
	const parts = text.split('.')
	if (parts.some((part) => Number(part) > 255 || (part.length > 1 && part.startsWith('0')))) return ''
	return text
}

function passtDial({addresses = [], exclude = [], gateway, management = false} = {}) {
	const skip = skipSet(exclude)
	const offered = Array.isArray(addresses) ? addresses : []
	const offeredSet = new Set(offered.map((row) => String(row?.address ?? '').trim().toLowerCase()).filter(Boolean))
	const gw = ipv4(gateway)
	if (!gw || skip.has(gw)) return {shared: '', gateway: ''}
	if (management === true) {
		const lan = offered.find((row) => !row?.tailscale && ipv4(row?.address) && !LOOPBACK.has(String(row.address).trim().toLowerCase()))
		const shared = lan ? ipv4(lan.address) : ''
		if (!shared) return {shared: '', gateway: ''}
		return {shared, gateway: gw}
	}
	const shared = [...skip].find((address) => offeredSet.has(address) && !LOOPBACK.has(address) && ipv4(address))
	if (!shared) return {shared: '', gateway: ''}
	return {shared, gateway: gw}
}

export function guestDialAddress(input = {}) {
	return passtDial(input).gateway
}

export function guestConnectorDialRefresh({username, dial = ''} = {}) {
	const user = String(username ?? '')
	if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(user) || user === 'root') throw new Error('Use a lower-case username')
	const peer = ipv4(dial)
	if (String(dial ?? '').trim() && !peer) throw new Error('Bad dial')
	const assign = peer ? `export MODC_DIAL=${sh(peer)}` : 'unset MODC_DIAL'
	const script = [
		assign,
		'python3 - <<\'PY\'',
		'import json, os',
		'path = os.path.expanduser("~/.config/omarchy-connector/config.json")',
		'with open(path) as handle:',
		'    cfg = json.load(handle)',
		'dial = os.environ.get("MODC_DIAL", "")',
		'if dial:',
		'    cfg["dial"] = dial',
		'else:',
		'    cfg.pop("dial", None)',
		'tmp = path + ".tmp"',
		'with open(tmp, "w") as handle:',
		'    json.dump(cfg, handle)',
		'    handle.write("\\n")',
		'os.chmod(tmp, 0o600)',
		'os.replace(tmp, path)',
		'PY',
		'export XDG_RUNTIME_DIR=/run/user/$(id -u)',
		'export DBUS_SESSION_BUS_ADDRESS=unix:path="$XDG_RUNTIME_DIR/bus"',
		'systemctl --user restart omarchy-connector.service',
	].join('\n')
	return {path: 'runuser', args: ['-u', user, '--', 'bash', '-lc', script]}
}

export function guestReachableUrl({addresses = [], port, exclude = [], gateway, management = false} = {}) {
	const n = Number(port)
	if (!Number.isInteger(n) || n < 1 || n > 65535) return ''
	const skip = skipSet(exclude)
	const offered = (Array.isArray(addresses) ? addresses : [])
	const rows = offered.filter((row) => {
		const address = String(row?.address ?? '').trim()
		return address && !skip.has(address.toLowerCase())
	})
	const offeredSet = new Set(offered.map((row) => String(row?.address ?? '').trim().toLowerCase()).filter(Boolean))
	const passt = passtDial({addresses, exclude, gateway, management})
	if (passt.shared) return httpsUrl(passt.shared, n)
	const sharesHostAddress = [...skip].some((address) => offeredSet.has(address) && !LOOPBACK.has(address))
	const gw = String(gateway ?? '').trim()
	if (sharesHostAddress && gw && !skip.has(gw.toLowerCase())) return httpsUrl(gw, n)
	const lan = rows.find((row) => !row.tailscale)
	if (lan) return httpsUrl(lan.address, n)
	if (gw && !skip.has(gw.toLowerCase())) return httpsUrl(gw, n)
	const chosen = rows[0]
	if (chosen) return httpsUrl(chosen.address, n)
	return ''
}

export function guestOwnAddresses(ifaces = []) {
	const out = []
	for (const iface of Array.isArray(ifaces) ? ifaces : []) {
		for (const row of Array.isArray(iface?.['ip-addresses']) ? iface['ip-addresses'] : []) {
			const address = String(row?.['ip-address'] ?? '').trim()
			if (address && !LOOPBACK.has(address.toLowerCase())) out.push(address)
		}
	}
	return out
}

export function guestDefaultGateway(routes = []) {
	for (const row of Array.isArray(routes) ? routes : []) {
		if (Number(row?.version) !== 4 || String(row?.destination ?? '') !== '0.0.0.0') continue
		const gw = String(row?.gateway ?? '').trim()
		if (gw && gw !== '0.0.0.0') return gw
	}
	return ''
}

export async function readUntilGateway(read, {deadline, now = Date.now, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), intervalMs = 1000} = {}) {
	for (;;) {
		const dial = String((await read()) ?? '').trim()
		if (dial) return dial
		const left = deadline - now()
		if (left <= 0) return ''
		await sleep(Math.min(intervalMs, left))
	}
}

export function guestGatewayFromIpRoute(text = '') {
	const match = /(?:^|\n)\s*default via (\S+)/.exec(String(text ?? ''))
	const gw = match?.[1] ?? ''
	if (!gw || gw === '0.0.0.0') return ''
	return gw
}

function isAlpine(osId = '', familyId = '') {
	return /alpine/.test(String(osId).toLowerCase()) || String(familyId).toLowerCase() === 'alpine'
}

function isDevuan(osId = '', familyId = '') {
	return /devuan/.test(String(osId).toLowerCase()) || String(familyId).toLowerCase() === 'devuan'
}

function isFedora(osId = '', familyId = '') {
	return /fedora|rhel|centos|rocky|alma/.test(`${osId} ${familyId}`.toLowerCase())
}

const PACKAGE_NAME = /^[A-Za-z0-9][A-Za-z0-9+._:-]{0,127}$/

function extraPackageCommand(names) {
	const list = names.map((n) => String(n))
	if (!list.length || list.some((n) => !PACKAGE_NAME.test(n))) return null
	const quoted = list.map((n) => `'${n}'`).join(' ')
	return ['bash', '-lc', [
		`if command -v apt-get >/dev/null 2>&1; then apt-get install -y -- ${quoted}`,
		`elif command -v dnf >/dev/null 2>&1; then dnf install -y -- ${quoted}`,
		`elif command -v pacman >/dev/null 2>&1; then pacman -S --needed --noconfirm -- ${quoted}`,
		`elif command -v zypper >/dev/null 2>&1; then zypper --non-interactive install -- ${quoted}`,
		`elif command -v apk >/dev/null 2>&1; then apk add --no-cache -- ${quoted}`,
		'else exit 1; fi',
	].join('; ')]
}

export function omarchyGuestAgentSeedCommand() {
	const script = [
		'set -euo pipefail',
		'if [ ! -d /run/archiso ]; then exit 0; fi',
		'if [ ! -d /mnt/usr/lib/systemd/system ]; then exit 0; fi',
		'if [ -x /mnt/usr/bin/qemu-ga ]; then exit 0; fi',
		'install -d -m 0755 /mnt/etc/systemd/system/multi-user.target.wants',
		"cat > /mnt/etc/systemd/system/modc-guest-agent-install << 'END'",
		'#!/bin/bash',
		'exec >>/var/log/modc-guest-agent.log 2>&1',
		'n=0',
		'while [ "$n" -lt 12 ]; do',
		'  pacman -Sy --needed --noconfirm qemu-guest-agent && systemctl enable --now qemu-guest-agent.service && exit 0',
		'  n=$((n + 1))',
		'  sleep 5',
		'done',
		'exit 1',
		'END',
		'chmod 0755 /mnt/etc/systemd/system/modc-guest-agent-install',
		"cat > /mnt/etc/systemd/system/modc-guest-agent.service << 'END'",
		'[Unit]',
		'Description=Install the QEMU guest agent',
		'After=network-online.target',
		'Wants=network-online.target',
		'StartLimitIntervalSec=3600',
		'StartLimitBurst=30',
		'ConditionPathExists=!/usr/bin/qemu-ga',
		'',
		'[Service]',
		'Type=oneshot',
		'TimeoutStartSec=180',
		'Restart=on-failure',
		'RestartSec=10',
		'ExecStart=/etc/systemd/system/modc-guest-agent-install',
		'',
		'[Install]',
		'WantedBy=multi-user.target',
		'END',
		'ln -sfn ../modc-guest-agent.service /mnt/etc/systemd/system/multi-user.target.wants/modc-guest-agent.service',
	].join('\n')
	return {path: 'bash', args: ['-lc', script]}
}

export function guestConnectorReadyCommand({username} = {}) {
	const user = String(username ?? '').trim()
	if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(user) || user === 'root') {
		return {path: 'bash', args: ['-lc', 'exit 1']}
	}
	return {path: 'bash', args: ['-lc', [
		`id ${user} >/dev/null 2>&1`,
		'! test -e /run/archiso',
		'! test -e /run/archinstall',
		'! test -d /run/live',
	].join(' && ')]}
}

export function connectorKind(osId = '') {
	const id = String(osId).toLowerCase()
	if (/win|macos|osx|darwin|haos|home-?assistant/.test(id)) return 'unsupported'
	return 'linux'
}

export function isNixosGuest(osId = '', nixos = false) {
	return nixos === true || /nixos/i.test(String(osId))
}

export function imageForExisting(list, osId) {
	const id = String(osId ?? '')
	const rows = Array.isArray(list) ? list : []
	const exact = rows.find((i) => i && i.id === id)
	if (exact) return exact
	const family = id.split('-')[0]
	if (!family || family === id) return null
	const successor = rows.find((i) => i && (i.familyId ?? String(i.id ?? '').split('-')[0]) === family)
	if (!successor) return null
	const found = {familyId: successor.familyId ?? family}
	if (typeof successor.adminGroup === 'string' && successor.adminGroup) found.adminGroup = successor.adminGroup
	return found
}

export function connectorCloudInit(img = {}) {
	const alpine = isAlpine(img.osId, img.familyId)
	const fedora = isFedora(img.osId, img.familyId)
	const python = img.familyId === 'arch' || img.familyId === 'up' ? 'python' : 'python3'
	const given = img.cloudInit && typeof img.cloudInit === 'object' ? img.cloudInit : {}
	const extra = Array.isArray(given.packages) ? given.packages : []
	const safeExtra = extra.map((n) => String(n)).filter((n) => PACKAGE_NAME.test(n))
	const packages = alpine ? ['qemu-guest-agent', 'qemu-guest-agent-openrc', 'python3', 'bash', 'curl', 'runuser', ...safeExtra] : ['qemu-guest-agent', python, ...(fedora ? ['policycoreutils', 'policycoreutils-python-utils'] : [])]
	const alpineInstall = `apk add --no-cache -- ${packages.map((n) => `'${n}'`).join(' ')} && rc-update add qemu-guest-agent default && rc-service qemu-guest-agent start`
	const enableGa = alpine
		? [['sh', '-c', alpineInstall]]
		: [['systemctl', 'enable', '--now', 'qemu-guest-agent']]
	const commands = [...enableGa]
	const username = String(img.username ?? '').trim()
	if (username && !alpine) commands.push(['loginctl', 'enable-linger', username])
	if (fedora) {
		commands.push(['/usr/sbin/setsebool', '-P', 'virt_qemu_ga_run_unconfined', '1'])
		commands.push(['/usr/sbin/semanage', 'permissive', '-a', 'virt_qemu_ga_t'])
		commands.push(['systemctl', 'restart', 'qemu-guest-agent'])
	}
	if (!alpine && extra.length) {
		const extraCmd = extraPackageCommand(extra)
		if (extraCmd) commands.push(extraCmd)
	}
	commands.push(...(Array.isArray(given.commands) ? given.commands : []))
	return {...given, packages, commands}
}

const PYTHON_IF_MISSING = [
	'if command -v python3 >/dev/null 2>&1 || command -v python >/dev/null 2>&1; then exit 0; fi',
	'if command -v apt-get >/dev/null 2>&1; then apt-get install -y python3',
	'elif command -v dnf >/dev/null 2>&1; then dnf install -y python3',
	'elif command -v pacman >/dev/null 2>&1; then pacman -S --needed --noconfirm python',
	'elif command -v zypper >/dev/null 2>&1; then zypper --non-interactive install python3',
	'elif command -v apk >/dev/null 2>&1; then apk add --no-cache python3',
	'else exit 1; fi',
].join('; ')

export function guestConnectorPrep({username, osId} = {}) {
	const cmds = []
	if (!isAlpine(osId) && !isDevuan(osId)) cmds.push({path: 'loginctl', args: ['enable-linger', String(username ?? '')]})
	if (!isNixosGuest(osId)) cmds.push({path: 'bash', args: ['-lc', PYTHON_IF_MISSING]})
	return cmds
}

export function defaultConnectorAbilities(os) {
	if (os !== 'linux') return {}
	return Object.fromEntries(LINUX_CONNECTOR_ALLOW.map((k) => [k, true]))
}

export function connectorAllowList(os, abilities = {}) {
	if (os !== 'linux') return ''
	return LINUX_CONNECTOR_ALLOW.filter((k) => abilities[k] === true).join(',')
}

const sh = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`

export function nixosGuestBootstrap({username} = {}) {
	const raw = String(username ?? '').trim()
	if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(raw) || raw === 'root') return {path: '/bin/sh', args: ['-lc', 'exit 1']}
	const script = [
		'export PATH="/run/current-system/sw/bin:$PATH"',
		'user=' + sh(raw),
		'if ! id "$user" >/dev/null 2>&1; then',
		'  useradd -m -s "$(command -v bash)" -G wheel "$user" || useradd -m -s "$(command -v bash)" "$user" || exit 1',
		'fi',
		'home=$(getent passwd "$user" | cut -d: -f6)',
		'if [ -n "$home" ]; then',
		'  mkdir -p "$home/.config/environment.d"',
		'  printf \'%s\\n\' "PATH=$home/.nix-profile/bin:/run/current-system/sw/bin:/usr/bin:/bin" > "$home/.config/environment.d/99-modc-path.conf"',
		'  chown -R "$user" "$home/.config" || true',
		'fi',
		'runuser -u "$user" -- bash -lc \'export PATH="$HOME/.nix-profile/bin:/run/current-system/sw/bin:$PATH"; command -v python3 >/dev/null 2>&1 || nix-env -iA nixos.python3\' || exit 1',
		'mp=$(mktemp -d)',
		'if mount -o ro /dev/disk/by-label/cidata "$mp" 2>/dev/null; then',
		'  hash=$(awk -v u="$user" \'$0 ~ ("- name: " u) {f=1} f && $1=="passwd:" {gsub(/[\\047"]/,"",$2); print $2; exit}\' "$mp/user-data")',
		'  umount "$mp" 2>/dev/null || true',
		'  if [ -n "$hash" ]; then printf \'%s:%s\\n\' "$user" "$hash" | chpasswd -e >/dev/null 2>&1 || true; unset hash; fi',
		'fi',
		'rm -rf "$mp"',
		'id "$user" >/dev/null 2>&1 && runuser -u "$user" -- bash -lc \'export PATH="$HOME/.nix-profile/bin:/run/current-system/sw/bin:$PATH"; command -v python3 >/dev/null 2>&1\'',
	].join('\n')
	return {path: '/bin/sh', args: ['-lc', script]}
}

// Later guest commands (loginctl, runuser, bash) are not at /bin on NixOS. Wrap them once.
export function nixosGuestExec(cmd) {
	if (!cmd || typeof cmd !== 'object' || cmd.path === '/bin/sh') return cmd
	const argv = [cmd.path, ...(Array.isArray(cmd.args) ? cmd.args : [])].map((part) => sh(part)).join(' ')
	const wrapped = {path: '/bin/sh', args: ['-lc', 'export PATH="/run/current-system/sw/bin:$PATH"; ' + argv]}
	if (cmd.input !== undefined) wrapped.input = cmd.input
	return wrapped
}

function installParts({source, server, ca, token, allow}) {
	const given = String(source ?? '').trim().replace(/\/+$/, '')
	const remote = HTTPS_BASE.test(given)
	const origin = String(server ?? '').replace(/\/+$/, '')
	if (!/^https:\/\/[A-Za-z0-9._:-]+$/.test(origin) && !/^https:\/\/\[[0-9a-f:.]+\](?::[0-9]{1,5})?$/i.test(origin)) throw new Error('The server address has to be https')
	if (!/^[a-f0-9]{64}$/.test(String(ca ?? ''))) throw new Error('The certificate fingerprint is not valid')
	if (!/^[A-Za-z0-9_-]{1,200}$/.test(String(token ?? ''))) throw new Error('The pairing code is not valid')
	const allowList = String(allow ?? '')
	if (allowList && !/^(?:terminal|desktop|manage|files|storage|backup|services|vms|containers)(?:,(?:terminal|desktop|manage|files|storage|backup|services|vms|containers))*$/.test(allowList)) throw new Error('The permission list is not valid')
	const src = remote ? given : `${origin}/api/connector`
	if (!HTTPS_BASE.test(src) && src !== `${origin}/api/connector`) throw new Error('The download address has to be https')
	const script = remote ? `${src}/main/connector/install.sh` : `${src}/install.sh`
	const args = `--server ${sh(origin)} --ca ${sh(ca)} --token ${sh(token)}${allowList ? ` --allow ${sh(allowList)}` : ''} --source ${sh(src)}`
	return {remote, script, args}
}

function originHostPort(origin) {
	const rest = String(origin ?? '').replace(/^https:\/\//i, '').replace(/\/+$/, '')
	if (!rest || rest.startsWith('[')) return null
	const colon = rest.lastIndexOf(':')
	if (colon <= 0) return {host: rest, port: '443'}
	return {host: rest.slice(0, colon), port: rest.slice(colon + 1)}
}

export function connectorInstallCommand({source, server, ca, token, allow, caPem, dial}) {
	const {remote, script, args} = installParts({source, server, ca, token, allow})
	const peer = ipv4(dial)
	const where = originHostPort(String(server ?? '').replace(/\/+$/, ''))
	const dialArgs = peer && where ? ` --dial ${sh(peer)}` : ''
	const connect = peer && where ? ` --connect-to ${sh(`${where.host}:${where.port}:${peer}:${where.port}`)}` : ''
	if (remote) return {command: `set -o pipefail; curl -fsSL --max-time 60 ${sh(script)} | bash -s -- ${args}${dialArgs}`, input: undefined}
	if (typeof caPem !== 'string' || !caPem.includes('BEGIN CERTIFICATE')) throw new Error('This server’s certificate is required')
	const command = [`set -o pipefail`, `d=$(mktemp -d)`, `trap 'rm -rf "$d"' EXIT`, `cat > "$d/ca.crt"`, `curl -fsSL --cacert "$d/ca.crt"${connect} --max-time 60 ${sh(script)} | bash -s -- ${args}${dialArgs}`].join('; ')
	return {command, input: caPem}
}

const MAC = /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/

export function guestMgmtRouteCommand({mac, gateway} = {}) {
	const link = String(mac ?? '').toLowerCase()
	const gw = ipv4(gateway)
	if (!MAC.test(link) || !gw) throw new Error('The management link needs a MAC and a gateway')
	const script = [
		'set -eu',
		`mac=${sh(link)}`,
		`gw=${sh(gw)}`,
		'dev=""',
		'for path in /sys/class/net/*; do',
		'  [ "$(cat "$path/address")" = "$mac" ] || continue',
		'  dev=${path##*/}',
		'done',
		'[ -n "$dev" ]',
		'ip link set "$dev" up',
		'if ! ip -4 -o addr show dev "$dev" | grep -q " inet "; then',
		'  if command -v nmcli >/dev/null 2>&1; then nmcli device connect "$dev" >/dev/null 2>&1 || true',
		'  elif command -v dhclient >/dev/null 2>&1; then dhclient -4 -1 "$dev" >/dev/null 2>&1 || true',
		'  elif command -v dhcpcd >/dev/null 2>&1; then dhcpcd -4 -w "$dev" >/dev/null 2>&1 || true',
		'  elif command -v udhcpc >/dev/null 2>&1; then udhcpc -i "$dev" -n -q >/dev/null 2>&1 || true',
		'  fi',
		'fi',
		'if command -v nmcli >/dev/null 2>&1; then',
		'  name=$(nmcli -g GENERAL.CONNECTION device show "$dev" 2>/dev/null || true)',
		'  if [ -n "$name" ] && [ "$name" != "--" ]; then nmcli connection modify "$name" ipv4.never-default yes ipv4.routes "$gw/32" >/dev/null 2>&1 || true; fi',
		'fi',
		'ip -4 route show default dev "$dev" | while read -r line; do ip route del $line || true; done',
		'ip route replace "$gw/32" dev "$dev"',
	].join('\n')
	return {path: 'bash', args: ['-lc', script]}
}

export function containerMgmtRouteCommand({nic = 'eth1', servers = []} = {}) {
	const dev = String(nic ?? '')
	if (!/^[a-z0-9]{1,15}$/.test(dev)) throw new Error('Bad management NIC')
	const hosts = (Array.isArray(servers) ? servers : []).map((row) => ipv4(row)).filter(Boolean)
	if (!hosts.length) throw new Error('The management link needs the server address')
	const script = [
		'set -eu',
		`dev=${sh(dev)}`,
		'ip link set "$dev" up',
		'if ! ip -4 -o addr show dev "$dev" | grep -q " inet "; then',
		'  if command -v dhclient >/dev/null 2>&1; then dhclient -4 -1 "$dev" >/dev/null 2>&1 || true',
		'  elif command -v dhcpcd >/dev/null 2>&1; then dhcpcd -4 -w "$dev" >/dev/null 2>&1 || true',
		'  elif command -v udhcpc >/dev/null 2>&1; then udhcpc -i "$dev" -n -q >/dev/null 2>&1 || true',
		'  fi',
		'fi',
		'gw=$(ip -4 route show default dev "$dev" | awk \'{print $3; exit}\')',
		'ip -4 route show default dev "$dev" | while read -r line; do ip route del $line || true; done',
		'[ -n "$gw" ]',
		...hosts.map((host) => `ip route replace ${sh(host)}/32 via "$gw" dev "$dev"`),
	].join('\n')
	return {path: 'bash', args: ['-lc', script]}
}

function connectorDataDir(username) {
	return username === 'root' ? '/root/.local/share/omarchy-connector' : `/home/${username}/.local/share/omarchy-connector`
}

function devuanSysvFollowup(username) {
	const user = String(username)
	const dir = connectorDataDir(user)
	const script = [
		'#!/bin/sh',
		'### BEGIN INIT INFO',
		'# Provides:          omarchy-connector',
		'# Required-Start:    $network $remote_fs',
		'# Required-Stop:     $network $remote_fs',
		'# Default-Start:     2 3 4 5',
		'# Default-Stop:      0 1 6',
		'# Short-Description: MODC connector',
		'### END INIT INFO',
		`USER=${user}`,
		`DIR=${dir}`,
		'PIDFILE=/run/omarchy-connector.pid',
		'case "$1" in',
		'start)',
		'  uid=$(id -u "$USER")',
		'  mkdir -p "/run/user/$uid"',
		'  chown "$USER" "/run/user/$uid"',
		'  start-stop-daemon --start --oknodo --background --make-pidfile --pidfile "$PIDFILE" --chuid "$USER" --exec /usr/bin/python3 -- "$DIR/agent.py"',
		'  ;;',
		'stop)',
		'  start-stop-daemon --stop --oknodo --pidfile "$PIDFILE" --retry 5',
		'  rm -f "$PIDFILE"',
		'  ;;',
		'restart) "$0" stop; "$0" start ;;',
		'esac',
		'exit 0',
	].join('\n')
	return [
		`cat > /etc/init.d/omarchy-connector <<'EOF'`,
		script,
		'EOF',
		'chmod 0755 /etc/init.d/omarchy-connector',
		'update-rc.d omarchy-connector defaults',
		'service omarchy-connector restart',
	].join('\n')
}

function alpineOpenrcFollowup(username) {
	const user = String(username)
	const dir = connectorDataDir(user)
	const unit = [
		'#!/sbin/openrc-run',
		'name="omarchy-connector"',
		'command="/usr/bin/env"',
		`command_args="python3 ${dir}/agent.py"`,
		`command_user="${user}"`,
		'supervisor=supervise-daemon',
		'respawn_delay=5',
		'pidfile="/run/omarchy-connector.pid"',
		'start_pre() {',
		`  uid=$(id -u ${user})`,
		'  mkdir -p "/run/user/$uid"',
		`  chown ${user} "/run/user/$uid"`,
		'}',
		'',
	].join('\n')
	return [
		`cat > /etc/init.d/omarchy-connector <<'EOF'`,
		unit,
		'EOF',
		'chmod +x /etc/init.d/omarchy-connector',
		'rc-update add omarchy-connector default',
		'rc-service omarchy-connector start',
	].join('\n')
}

export function guestConnectorExec({os, osId, username, source, server, ca, token, allow, caPem, dial}) {
	if (os !== 'linux') throw new Error('This operating system can’t run the connector.')
	if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(String(username ?? '')) || username === 'root') throw new Error('Use a lower-case username')
	const built = connectorInstallCommand({source, server, ca, token, allow, caPem, dial})
	if (isAlpine(osId) || isDevuan(osId)) {
		const enroll = `${built.command} --user-enroll-only`
		const followup = isDevuan(osId) ? devuanSysvFollowup(username) : alpineOpenrcFollowup(username)
		const exec = {path: 'bash', args: ['-lc', `runuser -u ${username} -- bash -lc ${sh(enroll)} && ${followup}`]}
		if (built.input) exec.input = built.input
		return exec
	}
	const session = 'export XDG_RUNTIME_DIR=/run/user/$(id -u); export DBUS_SESSION_BUS_ADDRESS=unix:path="$XDG_RUNTIME_DIR/bus"'
	const profile = isNixosGuest(osId) ? 'export PATH="$HOME/.nix-profile/bin:/run/current-system/sw/bin:$PATH"; ' : ''
	const exec = {path: 'runuser', args: ['-u', username, '--', 'bash', '-lc', `${profile}${session}; ${built.command} --user-enroll-only`]}
	if (built.input) exec.input = built.input
	return exec
}

export function containerConnectorExec({os, osId, source, server, ca, token, allow, caPem, dial}) {
	if (os !== 'linux') throw new Error('This operating system can’t run the connector.')
	const built = connectorInstallCommand({source, server, ca, token, allow, caPem, dial})
	const enroll = `${built.command} --user-enroll-only`
	if (isAlpine(osId) || isDevuan(osId)) {
		const followup = isDevuan(osId) ? devuanSysvFollowup('root') : alpineOpenrcFollowup('root')
		const exec = {path: 'bash', args: ['-lc', `export HOME=/root; ${enroll} && ${followup}`]}
		if (built.input) exec.input = built.input
		return exec
	}
	const session = 'export HOME=/root; export XDG_RUNTIME_DIR=/run/user/$(id -u); export DBUS_SESSION_BUS_ADDRESS=unix:path="$XDG_RUNTIME_DIR/bus"'
	const profile = isNixosGuest(osId) ? 'export PATH="$HOME/.nix-profile/bin:/run/current-system/sw/bin:$PATH"; ' : ''
	const exec = {path: 'bash', args: ['-lc', `${profile}${session}; ${enroll}`]}
	if (built.input) exec.input = built.input
	return exec
}
