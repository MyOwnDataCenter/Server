// The connector reads its connection on one thread while others send on it (reports, replies,
// terminals, desktops). A TLS connection isn't safe for that unless every read and write is taken in
// turn: before, it broke within seconds under load ("Connection closed"), which is how a Windows PC
// went on and off while someone watched it. This sends hard from four threads while reading for a
// few seconds, through Node's ws over TLS like the real server, and expects not one error.
import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {mkdtemp, readFile, rm} from 'node:fs/promises'
import https from 'node:https'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {test} from 'node:test'
import {WebSocketServer} from 'ws'

import {ensureTls} from '../omarchyd/tls.mjs'

const agent = fileURLToPath(new URL('../connector/agent.py', import.meta.url))

const CLIENT = `
import importlib.util, json, os, sys, threading, time
spec = importlib.util.spec_from_file_location("agent", sys.argv[1]); a = importlib.util.module_from_spec(spec); spec.loader.exec_module(a)
ws = a.WS("wss://127.0.0.1:%s/" % sys.argv[2], {}, sys.argv[3])
stop = threading.Event(); errors = []
def sender():
    n = 0
    while not stop.is_set():
        try:
            if n % 2: ws.send_text(json.dumps({"op": "metrics", "n": n, "pad": "y" * (100 + n % 20000)}))
            else: ws.send_binary(os.urandom(1000 + (n * 7919) % 200000))
        except Exception as e:
            errors.append("send " + repr(e)); return
        n += 1
for _ in range(4): threading.Thread(target=sender, daemon=True).start()
got = 0; end = time.time() + float(sys.argv[4])
try:
    while time.time() < end:
        ws.recv(); got += 1
except Exception as e:
    errors.append("recv " + repr(e))
stop.set(); time.sleep(0.2)
print(json.dumps({"got": got, "errors": errors[:3]}))
`

test('the connector’s connection survives sending on four threads while it reads, over TLS', async (t) => {
	const dir = await mkdtemp(join(tmpdir(), 'modc-tls-threads-'))
	t.after(() => rm(dir, {recursive: true, force: true}))
	await ensureTls({dir})
	const server = https.createServer({key: await readFile(join(dir, 'server.key')), cert: await readFile(join(dir, 'server.crt'))})
	const wss = new WebSocketServer({server, maxPayload: 16 * 1024 * 1024, perMessageDeflate: false})
	let received = 0
	const serverErrors = []
	wss.on('connection', (ws) => {
		ws.on('message', () => received++)
		ws.on('error', (e) => serverErrors.push(e.message))
		// Like omarchyd watching a machine: calls, pace and pings, all the time.
		const timer = setInterval(() => {
			if (ws.readyState !== ws.OPEN) return clearInterval(timer)
			for (let i = 0; i < 5; i++) ws.send(JSON.stringify({op: 'call', id: i, pad: 'x'.repeat(200 + ((Date.now() + i) % 3000))}))
			ws.ping()
		}, 5)
	})
	await new Promise((r) => server.listen(0, '127.0.0.1', r))
	t.after(() => (wss.clients.forEach((c) => c.terminate()), new Promise((r) => server.close(r))))
	const out = await new Promise((resolve, reject) =>
		execFile('python3', ['-c', CLIENT, agent, String(server.address().port), join(dir, 'ca.crt'), '6'], {timeout: 60_000, maxBuffer: 1 << 20}, (err, stdout, stderr) => (err ? reject(new Error(stderr || err.message)) : resolve(JSON.parse(stdout.trim().split('\n').pop())))),
	)
	assert.deepEqual(out.errors, [], 'no send or read failed')
	assert.deepEqual(serverErrors, [], 'the server read every frame cleanly')
	assert.ok(out.got > 500, `it kept reading (${out.got} messages)`)
	assert.ok(received > 500, `it kept sending (${received} messages)`)
})
