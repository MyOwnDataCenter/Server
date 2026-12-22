import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {test} from 'node:test'

const AGENT = fileURLToPath(new URL('../connector/agent.py', import.meta.url))

test('host posture works without os.uname (Windows) and reports no restart needed', () => {
	const code = `
import importlib.util, json, os, sys
spec = importlib.util.spec_from_file_location("agent", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
del os.uname
nothing = lambda p: False
print(json.dumps(mod._reboot_required(exists=nothing)))
p = mod.host_posture(exists=nothing, read_file=lambda p: None)
print(json.dumps([p["rebootRequired"], p["rebootReason"]]))
`
	const r = spawnSync('python3', ['-c', code, AGENT], {encoding: 'utf8'})
	assert.equal(r.status, 0, r.stderr)
	assert.deepEqual(r.stdout.trim().split('\n').map((l) => JSON.parse(l)), [[false, ''], [false, '']])
})
