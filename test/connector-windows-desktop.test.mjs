// Remote desktop on a Windows computer: the connector signs in to TightVNC on that PC (with the password
// TightVNC stores, obscured with the fixed VNC key) and gives the viewer a session that needs none.
// The DES values were checked against OpenSSL, and the sign-in against a real VNC server (x11vnc).
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {readFileSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import {test} from 'node:test'

const AGENT = fileURLToPath(new URL('../connector/agent.py', import.meta.url))
const py = (code) => {
	const r = spawnSync('python3', ['-c', `import importlib.util, sys, json, socket, struct, threading\nspec = importlib.util.spec_from_file_location("agent", sys.argv[1])\nm = importlib.util.module_from_spec(spec)\nspec.loader.exec_module(m)\n${code}`, AGENT], {encoding: 'utf8'})
	assert.equal(r.status, 0, r.stderr)
	return r.stdout.trim()
}

test('DES and the VNC password scheme match OpenSSL', () => {
	assert.equal(py(`print(m.des_block(bytes.fromhex("133457799bbcdff1"), bytes.fromhex("0123456789abcdef")).hex())`), '85e813540f0ab405')
	assert.equal(py(`print(m.des_block(bytes.fromhex("133457799bbcdff1"), bytes.fromhex("85e813540f0ab405"), decrypt=True).hex())`), '0123456789abcdef')
	// "secret12" as TightVNC stores it (the installer's Get-Obscured gives the same bytes).
	assert.equal(py(`print(m.vnc_stored_password(bytes.fromhex("24b5ae4ce15503c6")).decode())`), 'secret12')
	assert.equal(py(`print(m.vnc_auth_response(b"s3cret", bytes(range(16))).hex())`), 'fc9a2bb8546a63388eb45b530d3a6337')
})

test('TightVNC settings: port and password from its registry key; none when it isn’t installed', () => {
	const got = JSON.parse(
		py(`reg = {None: True, "RfbPort": 5901, "Password": bytes.fromhex("24b5ae4ce15503c6"), "UseVncAuthentication": 1}
def read(n):
    if n not in reg: raise OSError(2, "missing")
    return reg[n]
s = m.tightvnc_settings(read)
def gone(n): raise OSError(2, "no key")
print(json.dumps({"port": s["port"], "password": s["password"].decode(), "auth": s["auth"], "missing": m.tightvnc_settings(gone)}))`),
	)
	assert.deepEqual(got, {port: 5901, password: 'secret12', auth: true, missing: null})
})

test('the viewer gets a no-password session; the connector signs in to TightVNC; a wrong password is refused', () => {
	const out = py(`
def fake_tightvnc(password):
    a, b = socket.socketpair()
    def serve():
        a.sendall(b"RFB 003.008\\n")
        a.recv(12)
        a.sendall(b"\\x01\\x02")          # one kind of sign-in: VNC password
        assert a.recv(1) == b"\\x02"
        a.sendall(bytes(range(16)))        # the challenge
        ok = a.recv(16) == m.vnc_auth_response(password, bytes(range(16)))
        a.sendall(struct.pack(">I", 0 if ok else 1))
        if ok:
            got = a.recv(1)                # ClientInit, passed through from the viewer
            a.sendall(b"SERVERINIT" + got)
    threading.Thread(target=serve, daemon=True).start()
    return b
class Conn:
    def send(self, msg): pass
results = {}
for name, stored in (("right", b"s3cret"), ("wrong", b"nope")):
    seen = bytearray()
    class S(m.WinScreen):
        def out(self, data): seen.extend(data)
        def ended(self, why): pass
    try:
        s = S(Conn(), 1, settings={"port": 0, "password": stored, "auth": True}, connect=lambda port: fake_tightvnc(b"s3cret"))
    except RuntimeError as e:
        results[name] = str(e)
        continue
    s.write(b"RFB 003.008\\n"); s.write(b"\\x01"); s.write(b"\\x01")
    import time
    for _ in range(50):
        if b"SERVERINIT" in seen: break
        time.sleep(0.02)
    results[name] = seen.decode("latin1")
    s.close()
print(json.dumps(results))`)
	const r = JSON.parse(out)
	assert.equal(r.right, 'RFB 003.008\n\x01\x01\x00\x00\x00\x00SERVERINIT\x01', 'version, "no sign-in needed", OK, then the server’s own reply')
	assert.match(r.wrong, /didn’t accept the connector’s password/)
})

test('the Windows installer offers TightVNC as an extra, added only with the owner’s yes, for this PC only, and leaves an existing one alone', () => {
	const ps = readFileSync(new URL('../connector/install.ps1', import.meta.url), 'utf8')
	assert.match(ps, /\$TvncNewer -or -not \(Test-Path "HKLM:\\SOFTWARE\\TightVNC\\Server"\)/, 'only when TightVNC 2 isn’t set up')
	assert.match(ps, /Read-Host "Install TightVNC 2\.8 for remote desktop as well\? Windows asks for permission once \[y\/N\]"/)
	assert.match(ps, /if \(\$answer -match "\^\(y\|yes\)\$"\)/, 'no is the default: remote desktop works without it')
	assert.match(ps, /"LoopbackOnly"/)
	assert.match(ps, /AcceptHttpConnections -Type DWord -Value 0/)
	assert.match(ps, /0xe8, 0x4a, 0xd6, 0x60, 0xc4, 0x72, 0x1a, 0xe0/)
	assert.match(ps, /-Verb RunAs/)
	assert.doesNotMatch(ps, /-ArgumentList[^\n]*Password/, 'no password on a command line')
	assert.doesNotMatch(ps, /VALUE_OF_(CONTROL)?PASSWORD/, 'passwords are never installer options (they’d be in its log)')
	const agent = readFileSync(AGENT, 'utf8')
	assert.match(agent, /obj = open_windows_screen\(self, ch\) if IS_WINDOWS else Screen\(self, ch\)/)
})

test('TightVNC 2.8 comes from tightvnc.com, signed by GlavSoft, not winget (which now installs TightVNC 4)', () => {
	const ps = readFileSync(new URL('../connector/install.ps1', import.meta.url), 'utf8')
	assert.doesNotMatch(ps, /winget install --id GlavSoft\.TightVNC/)
	assert.match(ps, /\$TvncVersions = @\("2\.8\.\d+"(, "2\.8\.\d+")*\)/)
	assert.match(ps, /https:\/\/www\.tightvnc\.com\/download\/\$v\/tightvnc-\$v-gpl-setup-\$Bits\.msi/)
	// Only a download signed by GlavSoft is installed.
	assert.match(ps, /Get-AuthenticodeSignature -FilePath \$Msi/)
	assert.match(ps, /\$Sig\.Status -ne "Valid" -or \$Sig\.SignerCertificate\.Subject -notmatch "GlavSoft"/)
	assert.ok(ps.indexOf('Get-AuthenticodeSignature') < ps.indexOf('-Verb RunAs -Wait -PassThru -WindowStyle Hidden'), 'checked before it runs as administrator')
	// TightVNC's own installer, no firewall opening (it only takes connections from this PC).
	assert.match(ps, /"ADDLOCAL=Server", "SERVER_REGISTER_AS_SERVICE=1", "SERVER_ADD_FIREWALL_EXCEPTION=0"/)
	assert.match(ps, /"SET_LOOPBACKONLY=1", "VALUE_OF_LOOPBACKONLY=1"/)
	// TightVNC 3 or later is offered to be replaced; a failure says why.
	assert.match(ps, /\$TvncNewer = \$Tvnc -and \(\$Tvnc\.Version -match "\^\(\[3-9\]\|\\d\\d\)\\\."\)/)
	assert.match(ps, /"\/x", \$Old, "\/quiet"/)
	assert.match(ps, /Write-Warning "TightVNC wasn't set up: \$why/)
})

test('the Windows connector stays on until you turn it off on that PC', () => {
	const ps = readFileSync(new URL('../connector/install.ps1', import.meta.url), 'utf8')
	// At sign-in, and every 5 minutes after (a run while it's already running does nothing).
	assert.match(ps, /New-ScheduledTaskTrigger -AtLogOn/)
	assert.match(ps, /-RepetitionInterval \(New-TimeSpan -Minutes 5\)/)
	assert.match(ps, /-MultipleInstances IgnoreNew/)
	assert.match(ps, /-Trigger @\(\$AtLogOn, \$Every\)/)
	// Turn off disables the task (off across restarts) and stops it; Turn on enables and starts it.
	assert.match(ps, /Disable-ScheduledTask -TaskName \$t/)
	assert.match(ps, /Enable-ScheduledTask -TaskName \$t/)
	assert.match(ps, /My Own Data Center connector - Turn off/)
	assert.match(ps, /My Own Data Center connector - Turn on/)
	// The Microsoft Store's python shortcut is not Python.
	assert.match(ps, /\\WindowsApps\\/)
	const agent = readFileSync(AGENT, 'utf8')
	// A connection that goes quiet still ends (the server pings every 25 s), now counted per read.
	assert.match(agent, /self\.read_timeout = READ_TIMEOUT/)
	assert.match(agent, /deadline = time\.monotonic\(\) \+ self\.read_timeout/)
})
