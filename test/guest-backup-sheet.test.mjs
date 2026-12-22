import assert from 'node:assert/strict'
import {mkdtemp, readFile, rm} from 'node:fs/promises'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {test} from 'node:test'

import {build} from 'esbuild'
import React from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import {QueryClient, QueryClientProvider} from '@tanstack/react-query'

function setGlobal(name, value) {
	try {
		globalThis[name] = value
	} catch {
		Object.defineProperty(globalThis, name, {value, configurable: true, writable: true})
	}
}

function installDom() {
	class HTMLElement {}
	class Element extends HTMLElement {}
	setGlobal('HTMLElement', HTMLElement)
	setGlobal('Element', Element)
	const classList = {add() {}, remove() {}, contains() { return false }, toggle() {}}
	const body = {style: {}, appendChild() {}, removeChild() {}, nodeType: 1}
	setGlobal('document', {
		documentElement: {dataset: {}, classList, style: {}},
		body,
		activeElement: body,
		querySelector() { return null },
		querySelectorAll() { return [] },
		createElement() { return {style: {}, setAttribute() {}, appendChild() {}, classList, nodeType: 1} },
		addEventListener() {},
		removeEventListener() {},
		visibilityState: 'visible',
		getElementById() { return null },
	})
	setGlobal('window', globalThis)
	setGlobal('location', {hostname: 'localhost', pathname: '/', href: 'http://localhost/'})
	setGlobal('matchMedia', () => ({matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}}))
	setGlobal('localStorage', {getItem() { return null }, setItem() {}, removeItem() {}})
	setGlobal('sessionStorage', globalThis.localStorage)
	setGlobal('getComputedStyle', () => ({getPropertyValue() { return '' }}))
}

installDom()

const dir = await mkdtemp(join(new URL('.', import.meta.url).pathname, '.guest-backup-sheet-'))
const outfile = join(dir, 'backups.mjs')
await build({
	entryPoints: [new URL('../web/src/backups.tsx', import.meta.url).pathname],
	bundle: true,
	format: 'esm',
	outfile,
	jsx: 'automatic',
	platform: 'browser',
	external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client', 'react-dom/server', '@tanstack/react-query'],
	logLevel: 'silent',
	loader: {'.css': 'empty', '.svg': 'empty', '.png': 'empty'},
})
const backupsUi = await import(pathToFileURL(outfile).href)
await rm(dir, {recursive: true, force: true})

const {ListedBackupSheet} = backupsUi

const guestComputer = {
	id: 'guestconn01',
	name: 'Up Linux',
	online: true,
	allowed: false,
	on: false,
	enabled: false,
	folders: [],
	schedule: {frequency: 'off', hour: 3, weekday: 0},
	place: 'system',
	dest: 'system',
	running: null,
	last: null,
	nextRunAt: null,
	lastRestore: null,
	guestOf: '4f672b90',
}

const containerComputer = {
	...guestComputer,
	id: 'boxconn0001',
	name: 'demo-web',
	guestOf: '',
	containerOf: 'demo-web',
	containerHost: 'server',
}

const joinedComputer = {
	...guestComputer,
	id: 'aabbccddeeff',
	name: 'Jules',
	guestOf: '',
	allowed: false,
	on: false,
}

const machineDetails = {
	id: '4f672b90',
	vmid: 100,
	name: 'Up Linux',
	state: 'running',
	pending: false,
	hardware: {sockets: 1, cores: 2, cpuType: 'host', memoryMb: 2048, firmware: 'efi', machineType: 'q35', video: 'virtio', monitors: 1, nic: 'virtio', mac: '52:54:00:00:00:01', linkDown: false, disks: []},
	boot: [],
	options: {onBoot: false, startupOrder: null, startupDelay: 0, protection: false, tablet: true, acpi: true, kvm: true, agent: true, bootMenu: false, notes: ''},
	cloudInit: null,
	portForwards: [],
	snapshots: [],
	tasks: [],
	guestIps: [],
}

const backupStatus = {
	notice: null,
	destOffline: false,
	hostGone: false,
	previousOffline: false,
	destinations: [{id: 'system', name: 'System Store', online: true}, {id: 'server', name: 'This server', online: true}],
	customize: false,
	dest: 'server',
	previous: null,
}

function renderSheet(computer, seed) {
	const qc = new QueryClient({defaultOptions: {queries: {retry: false, staleTime: Infinity}}})
	seed(qc)
	return renderToStaticMarkup(
		React.createElement(
			QueryClientProvider,
			{client: qc},
			React.createElement(ListedBackupSheet, {c: computer, onClose() {}, chrome: 'bare'}),
		),
	)
}

test('Server Backups opens a listed computer through ListedBackupSheet', async () => {
	const src = await readFile(new URL('../web/src/backups.tsx', import.meta.url), 'utf8')
	assert.match(src, /<ListedBackupSheet /)
})

test('a VM connector on Server Backups opens the machine backup sheet', () => {
	assert.equal(typeof ListedBackupSheet, 'function')
	const html = renderSheet(guestComputer, (qc) => {
		qc.setQueryData(['machines.details', '4f672b90'], machineDetails)
		qc.setQueryData(['machines.backups', '4f672b90'], [])
		qc.setQueryData(['machines.backupStatus', '4f672b90'], backupStatus)
		qc.setQueryData(['machines.list'], [{id: '4f672b90', name: 'Up Linux', hostId: 'server', state: 'running'}])
	})
	assert.match(html, /Back up now/)
	assert.match(html, /Backup to System Store/)
	assert.equal(/joined without Backups allowed/.test(html), false)
	assert.equal(/Backups are switched off for this computer/.test(html), false)
})

test('a container connector on Server Backups opens the container backup sheet', () => {
	assert.equal(typeof ListedBackupSheet, 'function')
	const html = renderSheet(containerComputer, (qc) => {
		qc.setQueryData(['containers.list'], [{name: 'demo-web', status: 'running', job: null, hostId: 'server'}])
		qc.setQueryData(['containers.backups', 'server', 'demo-web'], [])
		qc.setQueryData(['containers.backupStatus', 'server', 'demo-web'], backupStatus)
	})
	assert.match(html, /Back up now/)
	assert.match(html, /Backup to System Store/)
	assert.equal(/joined without Backups allowed/.test(html), false)
	assert.equal(/Backups are switched off for this computer/.test(html), false)
})

test('a joined computer on Server Backups still opens the folder backup sheet', () => {
	assert.equal(typeof ListedBackupSheet, 'function')
	const html = renderSheet(joinedComputer, () => {})
	assert.match(html, /joined without Backups allowed/)
	assert.equal(/Back up now/.test(html), false)
})
