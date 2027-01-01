import {createHash} from 'node:crypto'

const WIRED_NEEDED = 'A wired connection is needed.'
const IFNAME = /^[a-z0-9-]{1,15}$/

const sanitizeHostname = (name) => String(name ?? '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 63).replace(/-+$/, '')

export const lanIdentityWanted = (value) => value === true

export function ethernetLanLink({iface, type, wireless} = {}) {
	if (wireless === true || type !== 1 || typeof iface !== 'string' || !iface) return {ok: false, reason: WIRED_NEEDED}
	return {ok: true, iface}
}

export function guestHostnameAllowed(guestHost, serverHost) {
	return sanitizeHostname(guestHost) !== sanitizeHostname(serverHost)
}

export function linuxMdnsOffCommands() {
	return [
		['systemctl', 'disable', '--now', 'avahi-daemon.service', 'avahi-daemon.socket'],
		['systemctl', 'mask', 'avahi-daemon.service', 'avahi-daemon.socket'],
		['mkdir', '-p', '/etc/systemd/resolved.conf.d'],
		['sh', '-c', 'printf "[Resolve]\\nMulticastDNS=no\\n" > /etc/systemd/resolved.conf.d/no-mdns.conf'],
		['systemctl', 'restart', 'systemd-resolved.service'],
	]
}

export function alpineMdnsOffCommands() {
	return [
		['rc-service', 'avahi-daemon', 'stop'],
		['rc-update', 'del', 'avahi-daemon'],
	]
}

export function alpineGuest(osId = '', familyId = '') {
	return /alpine/.test(String(osId ?? '').toLowerCase()) || String(familyId ?? '').toLowerCase() === 'alpine'
}

export function windowsMdnsOffCommands() {
	return [
		{path: 'reg.exe', args: ['add', 'HKLM\\SYSTEM\\CurrentControlSet\\Services\\Dnscache\\Parameters', '/v', 'EnableMDNS', '/t', 'REG_DWORD', '/d', '0', '/f']},
		{path: 'reg.exe', args: ['add', 'HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows NT\\DNSClient', '/v', 'EnableMulticast', '/t', 'REG_DWORD', '/d', '0', '/f']},
		{path: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-Command', 'Restart-Service -Name Dnscache -Force']},
	]
}

export const macvtapName = (id) => `mv-${id}`

export const MGMT_ADDRESS = '10.87.80.2'
export const MGMT_PREFIX = 24

export function mgmtMac(mac) {
	const parts = String(mac ?? '').toLowerCase().split(':')
	if (parts.length !== 6 || parts.some((part) => !/^[0-9a-f]{2}$/.test(part))) return ''
	const last = (parseInt(parts[5], 16) ^ 0x80) & 0xff
	parts[5] = last.toString(16).padStart(2, '0')
	if (parseInt(parts[0], 16) & 1) parts[0] = (parseInt(parts[0], 16) & 0xfe).toString(16).padStart(2, '0')
	return parts.join(':')
}

export function macvlanName(id) {
	const name = `mc-${id}`
	if (IFNAME.test(name)) return name
	return `mc-${createHash('sha256').update(String(id)).digest('hex').slice(0, 12)}`
}

export function vmNicXml({lanIdentity, management, mac, nic, linkDown, forwards, tap, order} = {}) {
	const down = linkDown ? "<link state='down'/>" : ''
	const boot = order ?? ''
	if (lanIdentityWanted(lanIdentity)) {
		// managed='no': libvirt opens the macvtap the helper made, with the guest's MAC, instead of making its own tap.
		const lan = `<interface type='ethernet'><target dev='${tap}' managed='no'/><mac address='${mac}'/><model type='${nic}'/>${down}${boot}</interface>`
		if (management !== true) return lan
		const linkMac = mgmtMac(mac)
		// A private passt address, not the host LAN address, so the LAN NIC stays the guest's own address.
		const link = `<interface type='user'><mac address='${linkMac}'/><ip address='${MGMT_ADDRESS}' family='ipv4' prefix='${MGMT_PREFIX}'/><backend type='passt'/><model type='${nic}'/>${down}</interface>`
		return `${lan}${link}`
	}
	return `<interface type='user'><backend type='passt'/><mac address='${mac}'/><model type='${nic}'/>${down}${forwards ?? ''}${boot}</interface>`
}
