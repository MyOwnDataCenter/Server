import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {mkdtemp, rm, writeFile} from 'node:fs/promises'
import {fileURLToPath} from 'node:url'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

// A Mac's desktop is Apple's Screen Sharing. The connector signs in to it on the Mac with the VNC password
// the installer made, and gives the viewer a no-password session with the real screen, mouse and keyboard.
const AGENT = fileURLToPath(new URL('../connector/agent.py', import.meta.url))
const py = (code) => {
	const r = spawnSync('python3', ['-c', `import importlib.util, sys, json, socket, struct, threading, time\nspec = importlib.util.spec_from_file_location("agent", sys.argv[1])\nm = importlib.util.module_from_spec(spec)\nspec.loader.exec_module(m)\n${code}`, AGENT], {encoding: 'utf8'})
	assert.equal(r.status, 0, r.stderr)
	return r.stdout.trim()
}

// Apple's Screen Sharing greets with RFB 003.889. With "VNC viewers may control screen with password" on,
// it offers VNC sign-in (2) next to Apple's own kinds; without it, only Apple's (30, 33, 35, 36).
const FAKE = `
def fake_apple(password, types=(30, 2)):
    a, b = socket.socketpair()
    def serve():
        a.sendall(b"RFB 003.889\\n")
        a.recv(12)
        a.sendall(bytes([len(types)]) + bytes(types))
        pick = a.recv(1)
        if pick != b"\\x02":
            return
        a.sendall(bytes(range(16)))
        ok = a.recv(16) == m.vnc_auth_response(password, bytes(range(16)))
        a.sendall(struct.pack(">I", 0 if ok else 1))
        if ok:
            got = a.recv(1)
            a.sendall(b"SERVERINIT" + got)
            while True:
                data = a.recv(64)
                if not data:
                    break
                a.sendall(b"ECHO" + data)
    threading.Thread(target=serve, daemon=True).start()
    return b
class Conn:
    def send(self, msg): pass
`

test('the viewer gets the Mac’s screen with a no-password session; the connector signs in to Screen Sharing', () => {
	const r = JSON.parse(
		py(`${FAKE}
results = {}
for name, stored, types in (("right", b"Ab3dE6gH", (30, 2)), ("wrong", b"nope1234", (30, 2)), ("no_vnc_password", b"Ab3dE6gH", (30, 33, 35, 36))):
    seen = bytearray()
    class S(m.MacScreen):
        def out(self, data): seen.extend(data)
        def ended(self, why): pass
    try:
        s = S(Conn(), 1, settings={"port": 5900, "password": stored, "auth": True}, connect=lambda port, t=types: fake_apple(b"Ab3dE6gH", t))
    except RuntimeError as e:
        results[name] = str(e)
        continue
    s.write(b"RFB 003.008\\n"); s.write(b"\\x01"); s.write(b"\\x01")
    for _ in range(50):
        if b"SERVERINIT" in seen: break
        time.sleep(0.02)
    s.write(b"\\x05\\x01\\x00\\x10\\x00\\x20")  # a mouse click goes through to the Mac
    for _ in range(50):
        if b"ECHO" in seen: break
        time.sleep(0.02)
    results[name] = seen.decode("latin1")
    s.close()
print(json.dumps(results))`),
	)
	assert.ok(r.right.startsWith('RFB 003.008\n\x01\x01\x00\x00\x00\x00SERVERINIT\x01'), 'version, "no sign-in needed", OK, then the Mac’s own reply')
	assert.ok(r.right.includes('ECHO\x05\x01\x00\x10\x00\x20'), 'mouse and keyboard reach Screen Sharing')
	assert.match(r.wrong, /Screen Sharing refused the connector’s password/)
	assert.match(r.no_vnc_password, /needs its VNC password option on/)
})

test('the Mac says why its desktop isn’t ready, in steps the owner can follow', async () => {
	const dir = await mkdtemp(join(os.tmpdir(), 'mac-screen-'))
	try {
		const pwFile = join(dir, 'mac-screen-password')
		await writeFile(pwFile, 'Ab3dE6gH\n')
		const r = JSON.parse(
			py(`${FAKE}
cfg = m.mac_screen_settings(${JSON.stringify(pwFile)})
def refuse(port): raise ConnectionRefusedError(61, "refused")
print(json.dumps({
    "settings": {"port": cfg["port"], "password": cfg["password"].decode()},
    "missing": m.mac_screen_settings(${JSON.stringify(join(dir, 'none'))}),
    "ready": m.mac_screen_status(cfg, connect=lambda p: fake_apple(b"Ab3dE6gH", (30, 2))),
    "off": m.mac_screen_status(cfg, connect=refuse),
    "no_vnc": m.mac_screen_status(cfg, connect=lambda p: fake_apple(b"Ab3dE6gH", (30, 33, 35, 36))),
    "not_set_up": m.mac_screen_status({}, connect=refuse),
}))`),
		)
		assert.deepEqual(r.settings, {port: 5900, password: 'Ab3dE6gH'})
		assert.equal(r.missing, null)
		assert.deepEqual(r.ready, [true, ''])
		assert.equal(r.off[0], false)
		assert.match(r.off[1], /Screen Sharing is off on this Mac\. Run the connector’s install command again for the steps/)
		assert.match(r.no_vnc[1], /needs its VNC password option on/)
		assert.equal(r.not_set_up[0], false)
	} finally {
		await rm(dir, {recursive: true, force: true})
	}
})

test('checking Screen Sharing never signs in, and a working one is checked once a minute', () => {
	const r = JSON.parse(
		py(`${FAKE}
picked = []
def watch(port):
    a, b = socket.socketpair()
    def serve():
        a.sendall(b"RFB 003.889\\n"); a.recv(12); a.sendall(b"\\x02\\x1e\\x02")
        a.settimeout(1)
        try:
            picked.append(a.recv(1))
        except OSError:
            picked.append(b"")
    threading.Thread(target=serve, daemon=True).start()
    return b
ok = m.mac_screen_status({"port": 5900, "password": b"x", "auth": True}, connect=watch)
time.sleep(0.3)
calls = []
def status():
    calls.append(1)
    return (len(calls) > 1, "")
first = m.mac_screen_status_paced(now=100.0, status=status)
second = m.mac_screen_status_paced(now=105.0, status=status)
third = m.mac_screen_status_paced(now=110.0, status=status)
fourth = m.mac_screen_status_paced(now=150.0, status=status)
fifth = m.mac_screen_status_paced(now=171.0, status=status)
print(json.dumps({"ok": ok, "picked": [p.decode("latin1") for p in picked], "calls": len(calls), "seq": [first[0], second[0], third[0], fourth[0], fifth[0]]}))`),
	)
	assert.deepEqual(r.ok, [true, ''])
	assert.deepEqual(r.picked, [''], 'the check closes before choosing a sign-in, so nothing signs in')
	assert.deepEqual(r.seq, [false, false, true, true, true])
	assert.equal(r.calls, 3, 'not ready: again after 10 seconds; ready: again only after a minute')
})

test('the Mac keeps Desktop when it joins; its desktop is the connector’s own, then Screen Sharing', async () => {
	const agent = (await import('node:fs')).readFileSync(AGENT, 'utf8')
	assert.match(agent, /^MAC_ABILITIES = \("terminal", "files", "manage", "desktop"\)/m)
	assert.match(agent, /if IS_MAC:\n {8}return mac_desktop_kind\(\)/)
	assert.match(agent, /if \(has_sharing or _mac_sharing_set_up\)\(\):\n {8}ok, why = \(sharing or mac_screen_status_paced\)\(\)\n {8}if ok:\n {12}return \{"kind": "macvnc", "ok": True, "why": ""\}/)
	const kept = JSON.parse(py(`print(json.dumps(m.supported_abilities({"desktop": True, "terminal": True, "vms": True}, windows=False, mac=True, lxc=False)))`))
	assert.equal(kept.desktop, true)
	assert.equal(kept.terminal, true)
	assert.equal(kept.vms, false)
})

test('every Mac message fits the web’s status line and a closed session’s reason', () => {
	const sizes = JSON.parse(py(`print(json.dumps([len(v.encode()) for k, v in m.MAC_SCREEN_WORDS.items() if k != "who"] + [len(("Screen Sharing is off on this Mac. " + m.MAC_SCREEN_SETUP).encode())]))`))
	for (const n of sizes) assert.ok(n <= 120, `${n} bytes`)
})
