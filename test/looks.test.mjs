import assert from 'node:assert/strict'
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {createConnector} from '../omarchyd/connector.mjs'
import {cleanLook, createLooks, ICON_SIZES, pngFrom} from '../omarchyd/looks.mjs'
import {ensureTls} from '../omarchyd/tls.mjs'
import {ALLOWED} from '../server/app.mjs'
import {fleetList} from '../web/src/fleet/list.ts'

const PNG_BYTES = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082', 'hex')
const PNG = `data:image/png;base64,${PNG_BYTES.toString('base64')}`

const tmp = () => mkdtemp(join(os.tmpdir(), 'modc-looks-'))

test('a look keeps only valid parts, and refuses a bad one with a reason', () => {
	assert.deepEqual(cleanLook({name: '  Media   box ', glyph: 'media', color: '#3DDC4A'}), {name: 'Media box', glyph: 'media', color: '#3ddc4a'})
	assert.deepEqual(cleanLook({name: '', glyph: '', color: '', picture: ''}), {})
	assert.deepEqual(cleanLook({picture: PNG}), {picture: PNG})
	assert.throws(() => cleanLook({glyph: '<script>'}), /isn’t one of the choices/)
	assert.throws(() => cleanLook({color: 'red; background:url(x)'}), /colour/)
	assert.throws(() => cleanLook({name: 'x'.repeat(61)}), /60 characters/)
	assert.throws(() => cleanLook({picture: 'data:image/svg+xml;base64,PHN2Zy8+'}), /PNG/)
	assert.throws(() => cleanLook({picture: `data:image/png;base64,${Buffer.from('<svg onload=alert(1)>').toString('base64')}`}), /PNG/)
	assert.equal(pngFrom(PNG, 10), null, 'too big for the limit')
	assert.ok(pngFrom(PNG, 1000))
})

test('looks are kept per machine, cleared when emptied, and survive a restart', async () => {
	const dir = await tmp()
	try {
		const looks = createLooks({dataDir: dir})
		await looks.set('guest', 'vm1', {name: 'Plex', glyph: 'media', color: '#ff9f0a'})
		await looks.set('container', 'nas:db', {picture: PNG})
		await looks.set('server', 'server', {name: 'Rack'})
		assert.deepEqual(await looks.list(), {'guest:vm1': {name: 'Plex', glyph: 'media', color: '#ff9f0a'}, 'container:nas:db': {picture: PNG}, 'server:server': {name: 'Rack'}})
		await looks.set('server', 'server', {})
		const again = createLooks({dataDir: dir})
		assert.deepEqual(Object.keys(await again.list()).sort(), ['container:nas:db', 'guest:vm1'])
		await assert.rejects(looks.set('planet', 'x', {name: 'no'}), /Nothing to change/)
		await again.forget('guest', 'vm1')
		assert.deepEqual(Object.keys(await again.list()), ['container:nas:db'])
	} finally {
		await rm(dir, {recursive: true, force: true})
	}
})

test('a damaged looks.json is left alone', async () => {
	const dir = await tmp()
	try {
		await writeFile(join(dir, 'looks.json'), '{nope')
		const looks = createLooks({dataDir: dir})
		await assert.rejects(looks.set('guest', 'vm1', {name: 'x'}), /damaged/)
		assert.equal(await readFile(join(dir, 'looks.json'), 'utf8'), '{nope')
	} finally {
		await rm(dir, {recursive: true, force: true})
	}
})

test('this server’s icon: every size as a PNG, a new version each time, and back to standard', async () => {
	const dir = await tmp()
	try {
		const looks = createLooks({dataDir: dir})
		assert.equal(await looks.icon(), null)
		assert.equal(await looks.iconFile(32), null)
		const sizes = Object.fromEntries(ICON_SIZES.map((s) => [s, PNG]))
		await assert.rejects(looks.setIcon({...sizes, 512: 'data:image/svg+xml;base64,PHN2Zy8+'}), /512×512/)
		await assert.rejects(looks.setIcon({32: PNG}), /64×64/)
		assert.equal(await looks.icon(), null, 'nothing kept from a refused icon')
		const v = await looks.setIcon(sizes)
		assert.match(v, /^[0-9a-f]{12}$/)
		assert.deepEqual(await looks.iconFile(192), PNG_BYTES)
		assert.equal(await looks.iconFile(100), null, 'only the sizes it keeps')
		assert.equal(await createLooks({dataDir: dir}).icon(), v, 'kept across a restart')
		assert.equal(await looks.setIcon(null), null)
		assert.equal(await looks.iconFile(192), null)
	} finally {
		await rm(dir, {recursive: true, force: true})
	}
})

test('Add a computer: the name and icon chosen there are used when it joins', async () => {
	const dir = await tmp()
	try {
		await ensureTls({dir})
		const joined = []
		const swarm = createConnector({dataDir: dir, tlsDir: dir, onJoined: (id, look) => joined.push([id, look])})
		const pair = (input) => swarm.procedures['swarm.pair'].run(input)
		await assert.rejects(pair({terminal: true, look: {glyph: 'not a glyph!'}}), /isn’t one of the choices/)
		const p = await pair({terminal: true, name: '  Studio   Mac ', look: {glyph: 'macos', color: '#0a84ff'}})
		const r = await swarm.enroll({token: p.token, info: {hostname: 'macbook'}, abilities: {terminal: true}})
		assert.equal(r.status, 200)
		assert.equal(r.body.name, 'Studio Mac')
		assert.deepEqual(joined, [[r.body.id, {glyph: 'macos', color: '#0a84ff'}]])
		const plain = await pair({terminal: true})
		const r2 = await swarm.enroll({token: plain.token, info: {hostname: 'laptop'}, abilities: {terminal: true}})
		assert.equal(r2.body.name, 'laptop')
		assert.equal(joined.length, 1)
	} finally {
		await rm(dir, {recursive: true, force: true})
	}
})

test('the page can reach the new calls, as the right kind', () => {
	assert.equal(ALLOWED['looks.list'], 'query')
	assert.equal(ALLOWED['looks.set'], 'mutation')
	assert.equal(ALLOWED['branding.icon'], 'query')
	assert.equal(ALLOWED['branding.setIcon'], 'mutation')
})

test('Home shows the names chosen here in place of the machines’ own', () => {
	const list = fleetList({
		server: {name: 'nobilis'},
		computers: [{id: 'c1', name: 'laptop', online: true, allowed: {}, on: {}}],
		guests: [{id: 'g1', name: 'debian-12', state: 'running'}],
		containers: [{id: 'db', name: 'db', state: 'running'}],
		looks: {'server:server': {name: 'Rack'}, 'guest:g1': {name: 'Plex'}, 'container:db': {glyph: 'disk'}},
	})
	const by = Object.fromEntries(list.map((m) => [`${m.kind}:${m.id}`, m.name]))
	assert.deepEqual(by, {'server:server': 'Rack', 'computer:c1': 'laptop', 'guest:g1': 'Plex', 'container:db': 'db'})
})
