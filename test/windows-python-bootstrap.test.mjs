import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {X509Certificate} from 'node:crypto'
import {mkdtemp, readFile, rm} from 'node:fs/promises'
import https from 'node:https'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {ensureTls} from '../omarchyd/tls.mjs'
import {connectorInstallCommandWindows} from '../web/src/swarm/installCommand.ts'

const SCRIPT = 'Write-Host "installer from the server"\n'
const runPython = (args) =>
	new Promise((resolve) => execFile('python3', args, {timeout: 30_000, env: {...process.env, HTTPS_PROXY: '', https_proxy: '', NO_PROXY: '*'}}, (error, stdout, stderr) => resolve({code: error ? (error.code ?? 1) : 0, stdout, stderr})))
const pythonOf = (command) => {
	const m = /& \$py -c '((?:[^']|'')*)' '((?:[^']|'')*)' '((?:[^']|'')*)' '((?:[^']|'')*)'/.exec(command)
	assert.ok(m, 'the command runs Python with the program, the server, the fingerprint and the script address')
	return m.slice(1).map((v) => v.replace(/''/g, "'"))
}

test('Windows command: Python first, pinned to the fingerprint; the old irm only without Python', () => {
	const {command, uninstall} = connectorInstallCommandWindows({source: '', server: 'https://192.168.25.63:7780', ca: 'c9'.repeat(32), token: 'y0KGZPDkSy_yXXbKyUgSzD-P45CkJuoJ', allow: 'terminal,manage'})
	const [code, server, pin, script] = pythonOf(command)
	assert.equal(server, 'https://192.168.25.63:7780')
	assert.equal(pin, 'c9'.repeat(32))
	assert.equal(script, 'https://192.168.25.63:7780/api/connector/install.ps1')
	assert.match(code, /PEM_cert_to_DER_cert/)
	assert.match(code, /create_default_context\(cadata=p\)/)
	assert.doesNotMatch(code, /"/, 'no double quotes: Windows PowerShell 5.1 mangles them in arguments to programs')
	assert.match(command, /\$py = @\(Get-Command py,python,python3 -All .*notlike '\*\\WindowsApps\\\*'/)
	assert.ok(command.indexOf('if ($py) {') < command.indexOf('irm -TimeoutSec 30 -SkipCertificateCheck'))
	assert.match(command, /install Python first \(winget install Python\.Python\.3\.12\)/)
	assert.match(command, /-Server 'https:\/\/192\.168\.25\.63:7780' -Ca 'c9c9/)
	assert.match(uninstall, /& \$py -c /)
	assert.doesNotMatch(command, /[^\x20-\x7e]/)
	const gh = connectorInstallCommandWindows({source: 'https://raw.githubusercontent.com/MyOwnDataCenter/server', server: 'https://192.168.25.63:7780', ca: 'c9'.repeat(32), token: 't', allow: ''})
	assert.doesNotMatch(gh.command, /\$py/)
})

test('the Python program gets the installer from the real server, and refuses another fingerprint', async () => {
	const dir = await mkdtemp(join(os.tmpdir(), 'modc-winpy-'))
	await ensureTls({dir, names: {ips: ['127.0.0.1'], dns: ['localhost']}})
	const [key, cert, caPem] = await Promise.all(['server.key', 'server.crt', 'ca.crt'].map((f) => readFile(join(dir, f), 'utf8')))
	const fingerprint = new X509Certificate(caPem).fingerprint256.replace(/:/g, '').toLowerCase()
	const server = https.createServer({key, cert}, (req, res) => {
		if (req.url === '/api/tls/ca.crt') return res.end(caPem)
		if (req.url === '/api/connector/install.ps1') return res.end(SCRIPT)
		res.statusCode = 404
		res.end()
	})
	await new Promise((r) => server.listen(0, '127.0.0.1', r))
	const origin = `https://127.0.0.1:${server.address().port}`
	try {
		const {command} = connectorInstallCommandWindows({source: '', server: origin, ca: fingerprint, token: 't', allow: ''})
		const [code, srv, pin, script] = pythonOf(command)
		const ok = await runPython(['-c', code, srv, pin, script])
		assert.equal(ok.code, 0, ok.stderr)
		assert.equal(ok.stdout, SCRIPT)
		const bad = await runPython(['-c', code, srv, '0'.repeat(64), script])
		assert.notEqual(bad.code, 0)
		assert.match(bad.stderr, new RegExp(`not the server in the command: its certificate fingerprint is ${fingerprint}`))
		assert.equal(bad.stdout, '', 'nothing to run when the fingerprint is wrong')
	} finally {
		server.close()
		await rm(dir, {recursive: true, force: true})
	}
})

test('install.ps1 gets the certificate through Python too, then checks its fingerprint', async () => {
	const ps1 = await readFile(new URL('../connector/install.ps1', import.meta.url), 'utf8')
	assert.doesNotMatch(ps1, /System\.Net\.WebClient|ServerCertificateValidationCallback/, 'no .NET TLS left in the installer')
	assert.match(ps1, /& \$Python -c \$CaFetch \$CaUrl \$CaFile/)
	assert.ok(ps1.indexOf('$Python = Find-Python') < ps1.indexOf('& $Python -c $CaFetch'), 'Python is found before it is used')
	assert.ok(ps1.indexOf('& $Python -c $CaFetch') < ps1.indexOf('if ($ActualCa -ne $ExpectedCa)'), 'the fingerprint is checked after the download')
	assert.ok(ps1.indexOf('if ($ActualCa -ne $ExpectedCa)') < ps1.indexOf('WriteAllBytes($CaPath'), 'only a matching certificate is saved')
})
