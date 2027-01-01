import {connectorKind, containerConnectorExec, containerMgmtRouteCommand, guestConnectorPrep, guestReachableUrl, isNixosGuest} from './guest-install.mjs'
import {RpcError} from './rpc.mjs'

export const LXC_CONNECTOR_ALLOW = ['terminal', 'files', 'manage', 'backup', 'services']

export function lxcConnectorAbilities() {
	return Object.fromEntries(LXC_CONNECTOR_ALLOW.map((k) => [k, true]))
}

export function lxcConnectorAllowList(abilities = {}) {
	return LXC_CONNECTOR_ALLOW.filter((k) => abilities[k] === true).join(',')
}

export function lxcBasePackagesCommand() {
	const script = [
		'i=0',
		'while [ "$i" -lt 30 ]; do',
		'  if command -v ip >/dev/null 2>&1; then',
		'    if ip route 2>/dev/null | grep -q "^default"; then break; fi',
		'  elif [ -s /etc/resolv.conf ]; then',
		'    break',
		'  fi',
		'  i=$((i + 1))',
		'  sleep 1',
		'done',
		'missing=0',
		'command -v python3 >/dev/null 2>&1 || command -v python >/dev/null 2>&1 || missing=1',
		'command -v curl >/dev/null 2>&1 || missing=1',
		'command -v bash >/dev/null 2>&1 || missing=1',
		'if [ "$missing" = 0 ]; then exit 0; fi',
		'if command -v apt-get >/dev/null 2>&1; then',
		'  export DEBIAN_FRONTEND=noninteractive',
		'  apt-get update || true',
		'  apt-get install -y python3 curl ca-certificates',
		'elif command -v dnf >/dev/null 2>&1; then',
		'  dnf install -y python3 curl ca-certificates',
		'elif command -v microdnf >/dev/null 2>&1; then',
		'  microdnf install -y python3 curl ca-certificates',
		'elif command -v pacman >/dev/null 2>&1; then',
		'  pacman -Sy --needed --noconfirm python curl ca-certificates',
		'elif command -v zypper >/dev/null 2>&1; then',
		'  zypper --non-interactive install python3 curl ca-certificates',
		'elif command -v apk >/dev/null 2>&1; then',
		'  apk add --no-cache bash python3 curl ca-certificates',
		'elif command -v xbps-install >/dev/null 2>&1; then',
		'  xbps-install -Sy python3 curl ca-certificates bash',
		'else',
		'  echo "This template has no package manager the connector can use" >&2',
		'  exit 1',
		'fi',
	].join('\n')
	return {path: '/bin/sh', args: ['-c', script]}
}

export function lxcUserBusCommand() {
	const script = [
		'command -v systemctl >/dev/null 2>&1 || exit 0',
		'uid=$(id -u) || exit 1',
		'systemctl start "user@${uid}.service" || exit 1',
		'i=0',
		'while [ "$i" -lt 25 ]; do',
		'  if [ -S "/run/user/${uid}/bus" ]; then exit 0; fi',
		'  i=$((i + 1))',
		'  sleep 0.2',
		'done',
		'echo "The user session did not start" >&2',
		'exit 1',
	].join('\n')
	return {path: '/bin/sh', args: ['-c', script]}
}

function nixosPythonCommand() {
	const script = [
		'export PATH="/run/current-system/sw/bin:$PATH"',
		'export HOME=/root',
		'export NIX_PATH="nixos=/nix/var/nix/profiles/per-user/root/channels/nixos${NIX_PATH:+:$NIX_PATH}"',
		'if ! command -v python3 >/dev/null 2>&1; then',
		'  nix-env -iA nixos.python3 || exit 1',
		'fi',
		'command -v python3 >/dev/null 2>&1',
	].join('\n')
	return {path: '/bin/sh', args: ['-lc', script]}
}

function lxcFlagCommand() {
	return {
		path: 'bash',
		args: ['-lc', 'mkdir -p /root/.local/share/omarchy-connector && touch /root/.local/share/omarchy-connector/lxc'],
	}
}

async function incusExec(run, name, cmd, {timeout = 120_000} = {}) {
	const args = ['exec', name, '--', cmd.path, ...(cmd.args ?? [])]
	try {
		await run(args, cmd.input !== undefined ? {input: cmd.input, timeout} : {timeout})
		return {exitcode: 0}
	} catch (error) {
		return {exitcode: error?.code ?? 1, stderr: error?.stderr ?? error?.message ?? String(error)}
	}
}

async function incusExecRetry(run, name, cmd, {sleep, attempts = 10, timeout} = {}) {
	let last = {exitcode: 1, stderr: ''}
	for (let i = 0; i < attempts; i++) {
		last = await incusExec(run, name, cmd, timeout ? {timeout} : {})
		if (last.exitcode === 0) return last
		if (i + 1 < attempts) await sleep(1500)
	}
	return last
}

export async function installLxcConnector({
	name,
	hostId = 'server',
	osId = '',
	run,
	pair,
	listAgents,
	caCertificate,
	sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
	enrollTimeoutMs = 10 * 60_000,
	excludeAddresses = [],
	management = false,
} = {}) {
	const n = String(name ?? '')
	const host = String(hostId ?? '').trim() || 'server'
	if (!n) throw new RpcError('BAD_REQUEST', 'Name a container')
	const os = connectorKind(osId)
	if (os === 'unsupported') throw new RpcError('PRECONDITION_FAILED', 'This operating system can’t run the connector.')

	const abilities = lxcConnectorAbilities()
	const pairOut = await pair({containerOf: n, containerHost: host, ...abilities})
	const url = guestReachableUrl({addresses: pairOut.addresses, port: pairOut.port, exclude: excludeAddresses})
	if (!url) throw new RpcError('PRECONDITION_FAILED', 'This server has no address the container can reach.')
	if (management) {
		const servers = (Array.isArray(pairOut.addresses) ? pairOut.addresses : []).map((row) => row?.address).filter(Boolean)
		const routed = await incusExecRetry(run, n, containerMgmtRouteCommand({servers}), {sleep, attempts: 8})
		if (routed.exitcode !== 0) throw new RpcError('PRECONDITION_FAILED', `${n} couldn’t open the private link to this server.`)
	}

	if (!isNixosGuest(osId)) {
		const base = await incusExecRetry(run, n, lxcBasePackagesCommand(), {sleep, attempts: 2, timeout: 10 * 60_000})
		if (base.exitcode !== 0) {
			const why = String(base.stderr || '').trim().split('\n').filter(Boolean).pop() || 'still not ready'
			throw new RpcError('PRECONDITION_FAILED', `${n} couldn’t prepare the connector installer. ${why}`.slice(0, 300))
		}
	}

	for (const cmd of guestConnectorPrep({username: 'root', osId})) {
		const prepared = await incusExecRetry(run, n, cmd, {sleep})
		if (prepared.exitcode !== 0) {
			const why = String(prepared.stderr || '').trim().split('\n').filter(Boolean).pop() || 'still not ready'
			throw new RpcError('PRECONDITION_FAILED', `${n} couldn’t prepare the connector installer. ${why}`.slice(0, 300))
		}
	}
	if (isNixosGuest(osId)) {
		const py = await incusExec(run, n, nixosPythonCommand(), {timeout: 15 * 60_000})
		if (py.exitcode !== 0) {
			const why = String(py.stderr || '').trim().split('\n').filter(Boolean).pop() || 'still not ready'
			throw new RpcError('PRECONDITION_FAILED', `${n} couldn’t install Python for the connector. ${why}`.slice(0, 300))
		}
	}

	const bus = await incusExecRetry(run, n, lxcUserBusCommand(), {sleep, attempts: 5})
	if (bus.exitcode !== 0) {
		const why = String(bus.stderr || '').trim().split('\n').filter(Boolean).pop() || 'the user session did not start'
		throw new RpcError('PRECONDITION_FAILED', `${n} couldn’t prepare the connector installer. ${why}`.slice(0, 300))
	}

	const flag = await incusExec(run, n, lxcFlagCommand())
	if (flag.exitcode !== 0) throw new RpcError('PRECONDITION_FAILED', `${n} couldn’t mark itself as an LXC connector.`)

	const caPem = /^https:\/\//i.test(String(pairOut.source ?? '')) ? undefined : await caCertificate?.()
	const exec = containerConnectorExec({
		os,
		osId,
		source: pairOut.source,
		server: url,
		ca: pairOut.ca,
		token: pairOut.token,
		allow: lxcConnectorAllowList(abilities),
		caPem,
	})
	const installed = await incusExec(run, n, exec, {timeout: 10 * 60_000})
	if (installed.exitcode !== 0) {
		const why = String(installed.stderr || '').trim().split('\n').filter(Boolean).pop() || 'the installer failed'
		throw new RpcError('PRECONDITION_FAILED', `${n} couldn’t install the connector. ${why}`.slice(0, 300))
	}

	const tick = Math.min(1_000, Math.max(25, Math.floor(enrollTimeoutMs / 4)))
	const until = Date.now() + enrollTimeoutMs
	while (Date.now() < until) {
		const agents = await listAgents().catch(() => [])
		if ((Array.isArray(agents) ? agents : []).some((a) => a?.containerOf === n && (a.containerHost === host || (!a.containerHost && host === 'server')))) return {status: 'ok'}
		await sleep(tick)
	}
	throw new RpcError('PRECONDITION_FAILED', 'The connector didn’t join in time')
}
