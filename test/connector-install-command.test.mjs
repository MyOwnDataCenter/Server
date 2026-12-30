import assert from 'node:assert/strict'
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import {createServer} from 'node:http'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {createApp} from '../server/app.mjs'
import {createStore} from '../server/store.mjs'
import {connectorInstallCommand, connectorInstallCommandWindows} from '../web/src/swarm/installCommand.ts'

const ca = 'a'.repeat(64)
const token = 'b'.repeat(32)

test('a directory source becomes a curl URL on this server', () => {
	const server = 'https://10.1.2.3:7780'
	const got = connectorInstallCommand({
		source: '/home/joseph/code/omarchy-server',
		server,
		ca,
		token,
		allow: 'terminal,desktop,files',
	})
	assert.equal(got.command.includes('/home/joseph'), false)
	assert.match(got.command, /^curl -fsSLk https:\/\/10\.1\.2\.3:7780\/api\/connector\/install\.sh \| bash -s -- /)
	assert.match(got.command, /--server https:\/\/10\.1\.2\.3:7780 /)
	assert.match(got.command, /--source https:\/\/10\.1\.2\.3:7780\/api\/connector$/)
	assert.match(got.command, /--allow terminal,desktop,files /)
	assert.equal(got.uninstall, 'curl -fsSLk https://10.1.2.3:7780/api/connector/install.sh | bash -s -- --uninstall')
})

test('a GitHub source stays a raw URL without skipping certificate checks', () => {
	const got = connectorInstallCommand({
		source: 'https://raw.githubusercontent.com/MyOwnDataCenter/server/',
		server: 'https://10.1.2.3:7780',
		ca,
		token,
		allow: '',
	})
	assert.equal(
		got.command,
		`curl -fsSL https://raw.githubusercontent.com/MyOwnDataCenter/server/main/connector/install.sh | bash -s -- --server https://10.1.2.3:7780 --ca ${ca} --token ${token} --source https://raw.githubusercontent.com/MyOwnDataCenter/server`,
	)
	assert.equal(got.command.includes(' -k'), false)
	assert.equal(got.command.includes('-fsSLk'), false)
})

test('the server hands the guest the connector files without a sign-in', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'connector-files-'))
	const connectorDir = join(dir, 'connector')
	await mkdir(connectorDir)
	await writeFile(join(connectorDir, 'install.sh'), '#!/bin/bash\necho guest-install\n')
	await writeFile(join(connectorDir, 'agent.py'), 'print("agent")\n')
	await writeFile(join(connectorDir, 'install.ps1'), 'Write-Host windows-install\n')
	const store = await createStore(dir)
	const app = createApp({store, connectorDir, relayHost: '127.0.0.1'})
	const server = await new Promise((resolve) => {
		const listening = createServer(app)
		listening.listen(0, '127.0.0.1', () => resolve(listening))
	})
	try {
		const base = `http://127.0.0.1:${server.address().port}`
		const script = await fetch(`${base}/api/connector/install.sh`)
		assert.equal(script.status, 200)
		assert.match(await script.text(), /guest-install/)
		const agent = await fetch(`${base}/api/connector/agent.py`)
		assert.equal(agent.status, 200)
		assert.match(await agent.text(), /agent/)
		const ps = await fetch(`${base}/api/connector/install.ps1`)
		assert.equal(ps.status, 200)
		assert.match(await ps.text(), /windows-install/)
		assert.equal((await fetch(`${base}/api/connector/helper.py`)).status, 404)
		assert.equal((await fetch(`${base}/api/connector/..%2Finstall.sh`)).status, 404)
	} finally {
		server.close()
		await rm(dir, {recursive: true, force: true})
	}
})

test('machines-add-lxc is not offered as a public download', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'lxc-setup-'))
	const staticDir = join(dir, 'dist')
	await mkdir(join(dir, 'bin'), {recursive: true})
	await mkdir(staticDir)
	await writeFile(join(dir, 'bin', 'machines-add-lxc'), '#!/usr/bin/env bash\necho setup-lxc\n')
	const store = await createStore(dir)
	const app = createApp({store, staticDir, connectorDir: join(dir, 'connector'), relayHost: '127.0.0.1'})
	const server = await new Promise((resolve) => {
		const listening = createServer(app)
		listening.listen(0, '127.0.0.1', () => resolve(listening))
	})
	try {
		const base = `http://127.0.0.1:${server.address().port}`
		const script = await fetch(`${base}/api/setup/machines-add-lxc`)
		assert.equal(script.status, 404)
		assert.doesNotMatch(await script.text(), /setup-lxc/)
	} finally {
		server.close()
		await rm(dir, {recursive: true, force: true})
	}
})

test('the installer fetches connector files from this server with its own certificate', async () => {
	const script = await readFile(new URL('../connector/install.sh', import.meta.url), 'utf8')
	assert.match(script, /\*\/api\/connector\)/)
	assert.match(script, /--cacert "\$CONF\/server-ca\.crt"/)
	assert.match(script, /fetch_connector "\$\(connector_url agent\.py\)"/)
	assert.match(script, /fetch_connector "\$\(connector_url helper\.py\)"/)
	assert.match(script, /fetch_connector "\$\(connector_url vm-helper\.py\)"/)
	assert.match(script, /fetch_connector "\$\(connector_url virtio-multi-output\)"/)
	assert.match(script, /fetch_connector "\$\(connector_url lxc-helper\.py\)"/)
})

test('Windows: a PowerShell command from GitHub, or from this server with the certificate pinned by the installer', async () => {
	const server = 'https://10.1.2.3:7780'
	const gh = connectorInstallCommandWindows({source: 'https://raw.githubusercontent.com/MyOwnDataCenter/server/', server, ca, token, allow: 'terminal,files'})
	assert.equal(
		gh.command,
		`Write-Host 'Getting the connector installer from raw.githubusercontent.com ...'; [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12; try { $s = irm -TimeoutSec 30 'https://raw.githubusercontent.com/MyOwnDataCenter/server/main/connector/install.ps1' } catch { Write-Host "This PC can't reach raw.githubusercontent.com: $($_.Exception.Message)" -ForegroundColor Red; Write-Host 'Open My Own Data Center on this PC with an address that works here (like https://192.168.1.10:7780), and copy the command from there.'; return }; & ([scriptblock]::Create($s)) -Server '${server}' -Ca '${ca}' -Token '${token}' -Allow 'terminal,files' -Source 'https://raw.githubusercontent.com/MyOwnDataCenter/server'`,
	)
	assert.equal(gh.command.includes('SkipCertificateCheck'), false)
	assert.match(gh.uninstall, / -Uninstall$/)
	const local = connectorInstallCommandWindows({source: '/home/joseph/code/omarchy-server', server, ca, token, allow: ''})
	assert.match(local.command, /irm -TimeoutSec 30 -SkipCertificateCheck 'https:\/\/10\.1\.2\.3:7780\/api\/connector\/install\.ps1'/)
	assert.match(local.command, /^Write-Host 'Getting the connector installer from 10\.1\.2\.3:7780 \.\.\.'/)
	assert.match(local.command, /This PC can't reach 10\.1\.2\.3:7780/)
	assert.match(local.command, /SecurityProtocol -bor \[Net\.SecurityProtocolType\]::Tls12; try \{/)
	assert.match(local.command, /-Source 'https:\/\/10\.1\.2\.3:7780\/api\/connector'$/)
	const ps1 = await readFile(new URL('../connector/install.ps1', import.meta.url), 'utf8')
	assert.match(ps1, /fingerprint mismatch/)
	assert.match(ps1, /create_default_context\(cafile=sys\.argv\[2\]\)/)
	assert.match(ps1, /& \$Python \$FetchPath \$AgentUrl \$CaPath \$AgentPath/)
	assert.doesNotMatch(ps1, /OmarchyPinnedFetch|X509Certificate2\(/)
	assert.ok(ps1.indexOf('WriteAllBytes($CaPath') < ps1.indexOf('& $Python $FetchPath'), 'the authority is saved before the download uses it')
	assert.ok(ps1.indexOf('-notlike "*enroll*"') < ps1.indexOf('Write-Host "Joining $Server'))
	assert.match(ps1, /This PC can't open \$\(\$u\.Host\) port/)
})

test('Windows: the connector download script works with the pinned authority only', async () => {
	const {execFile} = await import('node:child_process')
	const {mkdtemp, writeFile} = await import('node:fs/promises')
	const {tmpdir} = await import('node:os')
	const {join} = await import('node:path')
	const ps1 = await readFile(new URL('../connector/install.ps1', import.meta.url), 'utf8')
	const py = ps1.match(/\$Fetch = @'\r?\n([\s\S]*?)\r?\n'@/)[1]
	const dir = await mkdtemp(join(tmpdir(), 'fetch-'))
	await writeFile(join(dir, 'fetch.py'), py)
	await writeFile(join(dir, 'ca.crt'), '')
	const r = await new Promise((resolve) => execFile('python3', [join(dir, 'fetch.py'), 'https://127.0.0.1:9/agent.py', join(dir, 'ca.crt'), join(dir, 'out')], (error, stdout, stderr) => resolve({code: error?.code ?? 0, stderr})))
	assert.notEqual(r.code, 0)
})
