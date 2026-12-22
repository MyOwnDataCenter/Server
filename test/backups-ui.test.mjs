import assert from 'node:assert/strict'
import {mkdtemp, readFile, rm} from 'node:fs/promises'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {test} from 'node:test'

import {build} from 'esbuild'
import React from 'react'
import {renderToStaticMarkup} from 'react-dom/server'

import {ALLOWED} from '../server/app.mjs'
import {computerSheetChanged, formatBackupHour, formatBackupStamp, formatBackupWhen, sameFolders, serverLastRun} from '../web/src/backupHelpers.ts'

const uiStub = `
import {createElement} from 'react'
export function Group({title, children, footer}) {
	return createElement('section', null, createElement('h2', null, title), children, footer ? createElement('p', null, footer) : null)
}
export function Row({label, sub, trailing}) {
	return createElement('div', null, label, sub, trailing)
}
export function Switch({on, label, disabled}) {
	return createElement('button', {type: 'button', role: 'switch', 'aria-checked': on, 'aria-label': label, disabled}, label)
}
export function Segmented({value, options, label}) {
	return createElement('div', {role: 'tablist', 'aria-label': label}, options.map((o) => createElement('button', {key: o.id, type: 'button', role: 'tab', 'aria-selected': o.id === value}, o.label)))
}
export function Field({id, label, control}) {
	return createElement('div', {className: 'field'}, createElement('label', {htmlFor: id}, label), control)
}
`
const iconsStub = `export function Icon() { return null }`

const dir = await mkdtemp(join(new URL('.', import.meta.url).pathname, '.backups-ui-'))
const outfile = join(dir, 'BackupsSection.mjs')
await build({
	entryPoints: [new URL('../web/src/machines/page/BackupsSection.tsx', import.meta.url).pathname],
	bundle: true,
	format: 'esm',
	outfile,
	jsx: 'automatic',
	platform: 'node',
	external: ['react', 'react/jsx-runtime'],
	plugins: [
		{
			name: 'stub-ui',
			setup(build) {
				build.onResolve({filter: /^\.\.\/\.\.\/ui$/}, () => ({path: 'ui', namespace: 'stub'}))
				build.onResolve({filter: /^\.\.\/\.\.\/icons$/}, () => ({path: 'icons', namespace: 'stub'}))
				build.onLoad({filter: /.*/, namespace: 'stub'}, (args) => ({
					contents: args.path === 'ui' ? uiStub : iconsStub,
					loader: 'jsx',
				}))
			},
		},
	],
	logLevel: 'silent',
})
const {BackupsSection, vmBackupFooter, containerBackupFooter, vmBackupDeleteBody, customizeOnDest} = await import(pathToFileURL(outfile).href)
await rm(dir, {recursive: true, force: true})

function renderBackups(props = {}) {
	return renderToStaticMarkup(
		React.createElement(BackupsSection, {
			rows: [],
			footer: '',
			onBackup() {},
			onRestore() {},
			onDelete() {},
			...props,
		}),
	)
}

test('#162 un-ticking and re-ticking a computer folder leaves the sheet unchanged', async () => {
	const savedFolders = ['Documents', 'Pictures']
	const savedSchedule = {frequency: 'daily', hour: 1, weekday: 0}

	assert.equal(sameFolders(['Documents', 'Pictures'], savedFolders), true)
	assert.equal(sameFolders(['Pictures', 'Documents'], savedFolders), true)
	assert.equal(sameFolders(['Pictures'], savedFolders), false)
	assert.equal(sameFolders(['Documents', 'Pictures', 'Music'], savedFolders), false)

	// Un-ticking Documents marks changed; re-ticking it at the end clears changed.
	assert.equal(computerSheetChanged(['Pictures'], savedFolders, savedSchedule, savedSchedule), true)
	assert.equal(computerSheetChanged(['Pictures', 'Documents'], savedFolders, savedSchedule, savedSchedule), false)
	assert.equal(computerSheetChanged(['Pictures', 'Documents'], savedFolders, {frequency: 'daily', hour: 2, weekday: 0}, savedSchedule), true)

	const src = await readFile(new URL('../web/src/backups.tsx', import.meta.url), 'utf8')
	assert.match(src, /computerSheetChanged\(/)
})

test('#437 backup schedule times and next run use the server time zone consistently', async () => {
	const nextRunAt = Date.parse('2026-11-21T03:00:00Z')
	const nowMs = Date.parse('2026-11-20T12:00:00Z')
	const threeAm = formatBackupHour(3)

	// Browser in New York viewing a UTC server sees tomorrow at 3:00 AM (UTC), not today at 10:00 PM.
	assert.equal(formatBackupWhen(nextRunAt, 'UTC', nowMs, 'America/New_York'), `tomorrow at ${threeAm} (UTC)`)
	// Browser in the same zone as the server omits the zone suffix.
	assert.equal(formatBackupWhen(nextRunAt, 'UTC', nowMs, 'UTC'), `tomorrow at ${threeAm}`)
	// Same-day run shows "today at ...".
	assert.equal(formatBackupWhen(Date.parse('2026-11-20T22:00:00Z'), 'UTC', nowMs, 'UTC'), `today at ${formatBackupHour(22)}`)
	// Later day shows weekday in server's time zone.
	assert.equal(formatBackupWhen(Date.parse('2026-11-22T03:00:00Z'), 'UTC', nowMs, 'America/New_York'), `Sunday at ${threeAm} (UTC)`)

	// Stamps render in the server time zone and tolerate an invalid time zone without throwing.
	assert.notEqual(formatBackupStamp(nextRunAt, 'UTC'), formatBackupStamp(nextRunAt, 'America/New_York'))
	assert.doesNotThrow(() => formatBackupWhen(nextRunAt, 'Invalid/Zone', nowMs, 'UTC'))
	assert.doesNotThrow(() => formatBackupStamp(nextRunAt, 'Invalid/Zone'))

	const src = await readFile(new URL('../web/src/backups.tsx', import.meta.url), 'utf8')
	assert.match(src, /formatBackupWhen\(/)
	assert.match(src, /formatBackupHour\(/)
	assert.match(src, /formatBackupStamp\(/)
})

test('#600 serverLastRun prefers status.last when computer backups push server runs past the history slice', async () => {
	const srv = {id: 'srv1', endedAt: 1000, ok: true}
	const comp = {id: 'c1', computer: 'pc1', endedAt: 2000, ok: true}

	assert.equal(serverLastRun({last: srv, history: [comp]}), srv)
	assert.equal(serverLastRun({last: null, history: [comp]}), null)
	assert.equal(serverLastRun({history: [comp, srv]}), srv)
	assert.equal(serverLastRun({history: [comp]}), null)

	const src = await readFile(new URL('../web/src/backups.tsx', import.meta.url), 'utf8')
	assert.match(src, /serverLastRun\(/)
})

test('a computer backup that skipped a folder or could not read files is a warning, not a green success', async () => {
	const mod = await import('../web/src/backupHelpers.ts')
	const backupGapText = mod.backupGapText ?? (() => '')
	const historyRowTone = mod.historyRowTone ?? (() => 'ok')
	const gap = backupGapText({skipped: ['Photos'], unreadable: true, files: 9})
	assert.equal(gap, 'Photos wasn’t found on this computer · 9 files couldn’t be read')
	assert.equal(backupGapText({skipped: ['Photos', 'Music']}), 'Photos, Music weren’t found on this computer')
	assert.equal(backupGapText({unreadable: true, files: 1}), '1 file couldn’t be read')
	assert.equal(backupGapText({skipped: [], unreadable: false, files: 4}), '')
	const warn = {endedAt: 1, ok: true, items: [{skipped: ['Photos'], unreadable: true, files: 9}]}
	assert.equal(historyRowTone(warn), 'warn')
	assert.equal(historyRowTone({endedAt: 1, ok: true, items: [{skipped: []}]}), 'ok')
	assert.equal(historyRowTone({endedAt: null, ok: false, items: []}), 'running')
	assert.equal(historyRowTone({endedAt: 1, ok: false, items: []}), 'bad')
	const src = await readFile(new URL('../web/src/backups.tsx', import.meta.url), 'utf8')
	assert.match(src, /backupGapText\(/)
	assert.match(src, /historyRowTone\(/)
})

test('a folder listing error stays visible when folders are already chosen', async () => {
	const mod = await import('../web/src/backupHelpers.ts')
	const folderListError = mod.folderListError ?? (() => null)
	assert.equal(folderListError({message: 'Study PC is offline right now'}), 'Study PC is offline right now')
	assert.equal(folderListError(null), null)
	const src = await readFile(new URL('../web/src/backups.tsx', import.meta.url), 'utf8')
	assert.match(src, /folderListError\(/)
	assert.equal(src.includes('folders.error && !c.folders.length'), false)
})

test('every kept computer backup is listed, not only the newest 20', async () => {
	const mod = await import('../web/src/backupHelpers.ts')
	const computerSnapshotRows = mod.computerSnapshotRows ?? ((rows) => (rows ?? []).slice(0, 20))
	const rows = Array.from({length: 25}, (_, i) => ({id: `s${i}`}))
	assert.equal(computerSnapshotRows(rows).length, 25)
	assert.equal(computerSnapshotRows(null).length, 0)
	const src = await readFile(new URL('../web/src/backups.tsx', import.meta.url), 'utf8')
	assert.match(src, /computerSnapshotRows\(/)
	assert.equal(src.includes('slice(0, 20)'), false)
	assert.match(src, /Removed computers/)
	assert.match(src, /remove: true/)
})

test('Cloudflare R2 and Backblaze B2 helpers and UI wiring', async () => {
	const mod = await import('../web/src/backupHelpers.ts')
	assert.equal(mod.s3ProviderLabel('r2'), 'Cloudflare R2')
	assert.equal(mod.s3ProviderLabel('backblaze'), 'Backblaze B2')
	assert.equal(mod.s3DerivedEndpoint('r2', 'acc123456'), 'https://acc123456.r2.cloudflarestorage.com')
	assert.equal(mod.s3DerivedEndpoint('backblaze', 's3.us-west-004.backblazeb2.com'), 'https://s3.us-west-004.backblazeb2.com')
	assert.equal(
		mod.s3HistorySummary({r2: {ok: true, uploaded: 3, uploadedBytes: 2048}, backblaze: {ok: true, mode: 'direct'}}, (n) => `${n} B`),
		' · 3 files (2048 B) to R2 · direct to Backblaze B2',
	)

	const src = await readFile(new URL('../web/src/backups.tsx', import.meta.url), 'utf8')
	assert.match(src, /S3Group/)
	assert.match(src, /S3SetupSheet/)
	assert.match(src, /backups\.s3\.configure/)
	assert.match(src, /backups\.s3\.test/)
	assert.match(src, /backups\.s3\.connectExisting/)
	assert.match(src, /backups\.s3\.disconnect/)
})

test('the backup section shows the place choices, the not-moved notice, and Move', () => {
	const html = renderBackups({customize: true, dest: 'linux-1', notice: {text: '2 previous backups not moved'}, rows: []})
	assert.match(html, /Backup to System Store/)
	assert.match(html, /Other machine/)
	assert.match(html, /This host/)
	assert.match(html, /2 previous backups not moved/)
	assert.match(html, />Move</)
})

test('a joined computer backup sheet offers System Store and other machine, not this host', async () => {
	const src = await readFile(new URL('../web/src/backups.tsx', import.meta.url), 'utf8')
	assert.match(src, /Backup to System Store/)
	assert.match(src, /Other machine/)
	assert.equal(/This host/.test(src.slice(src.indexOf('function ComputerSheet'), src.indexOf('export function ComputerBackups'))), false)
})

test('backup place is three mutually exclusive choices, and Other machine is a labeled field', () => {
	const host = renderBackups({customize: false, rows: []})
	assert.match(host, /Backup to System Store/)
	assert.match(host, /Other machine/)
	assert.match(host, /This host/)
	assert.equal(/<label[^>]*>Other machine<\/label>/.test(host), false)
	assert.equal(/<select/.test(host), false)

	const other = renderBackups({
		customize: true,
		dest: 'linux-1',
		destinations: [
			{id: 'system', name: 'System Store', online: true},
			{id: 'server', name: 'This server', online: true},
			{id: 'linux-1', name: 'Studio PC', online: true},
		],
		rows: [],
	})
	assert.match(other, />Other machine</)
	assert.match(other, /<select[^>]*class="field"/)
	assert.match(other, /Studio PC/)
	assert.equal(/Shop PC/.test(other), false)
	assert.equal(/ · Offline/.test(other), false)
})

test('the destination picker prints the destination name with no Offline suffix', () => {
	const html = renderBackups({
		customize: true,
		dest: 'linux-1',
		destinations: [
			{id: 'server', name: 'This server', online: true},
			{id: 'linux-1', name: 'Studio PC', online: true},
			{id: 'linux-2', name: 'Shop PC', online: false},
		],
		rows: [],
	})
	assert.match(html, /Shop PC/)
	assert.equal(/Shop PC · Offline/.test(html), false)
	assert.equal(/ · Offline/.test(html), false)
})

test('an offline current destination still shows its name after it leaves the destinations list', () => {
	const html = renderBackups({
		customize: true,
		dest: 'linux-2',
		destName: 'Shop PC',
		destinations: [
			{id: 'server', name: 'This server', online: true},
			{id: 'linux-1', name: 'Studio PC', online: true},
		],
		destOffline: true,
		rows: [{id: 'b1', date: 'today', size: '1 MB'}],
	})
	assert.match(html, /Shop PC/)
	assert.equal(/>linux-2</.test(html), false)
	assert.equal(/ · Offline/.test(html), false)
	assert.match(vmBackupFooter({customize: true, dest: 'linux-2', destName: 'Shop PC', destinations: [{id: 'server', name: 'This server'}]}), /Shop PC/)
	assert.equal(/linux-2/.test(vmBackupFooter({customize: true, dest: 'linux-2', destName: 'Shop PC', destinations: [{id: 'server', name: 'This server'}]})), false)
	assert.match(vmBackupDeleteBody({customize: true, dest: 'linux-2', destName: 'Shop PC', destinations: [{id: 'server', name: 'This server'}]}), /Shop PC/)
	assert.match(containerBackupFooter({customize: true, dest: 'linux-2', destName: 'Shop PC', destinations: [{id: 'server', name: 'This server'}]}), /Shop PC/)
})

test('a joined-host backup saved on this server stays labeled This server', () => {
	const html = renderBackups({
		customize: true,
		dest: 'server',
		host: 'abc123abc123',
		destName: 'This server',
		destinations: [
			{id: 'system', name: 'System Store', online: true},
			{id: 'server', name: 'This server', online: true},
			{id: 'linux-1', name: 'Studio PC', online: true},
		],
		rows: [],
	})
	assert.match(html, /This server/)
	assert.match(html, /<option[^>]*value="server"/)
	assert.equal(/<select[^>]*value="linux-1"/.test(html), false)
})

test('choosing Other machine with no destination does not fall back home', async () => {
	const src = await readFile(new URL('../web/src/machines/page/BackupsSection.tsx', import.meta.url), 'utf8')
	assert.match(src, /picker\[0\]\?\.id/)
	assert.equal(/onPlace\('other', picker\[0\]\?\.id\)/.test(src), false)
	assert.match(src, /if \(next === 'other'\)/)
})

test('a saved offline computer destination stays in the other-machine list', async () => {
	const src = await readFile(new URL('../web/src/backups.tsx', import.meta.url), 'utf8')
	const sheet = src.slice(src.indexOf('function ComputerSheet'), src.indexOf('export function ComputerBackups'))
	assert.match(sheet, /row\.id === c\.dest/)
	assert.equal(/filter\(\(row\) => row\.id !== c\.id && !row\.guestOf && !row\.containerOf && row\.online\)/.test(sheet), false)
})

test('the destination picker lists the status destinations and an offline destination disables Restore and Delete', () => {
	const html = renderBackups({
		customize: true,
		dest: 'linux-1',
		destinations: [
			{id: 'server', name: 'This server'},
			{id: 'linux-1', name: 'Studio PC'},
		],
		destOffline: true,
		rows: [{id: 'b1', date: 'today', size: '1 MB'}],
	})
	assert.match(html, /Studio PC/)
	assert.equal(/This server/.test(html), false)
	assert.match(html, /The destination is off or not responding/)
	assert.match(html, /padding:8px 12px[\s\S]*The destination is off or not responding/)
	assert.match(html, /disabled=""[^>]*>Restore</)
	assert.match(html, /disabled=""[^>]*>[\s\S]*Delete/)
})

test('backup destination procedures are on the web whitelist', () => {
	assert.equal(ALLOWED['machines.backupStatus'], 'query')
	assert.equal(ALLOWED['machines.setBackupPlace'], 'mutation')
	assert.equal(ALLOWED['machines.movePreviousBackups'], 'mutation')
	assert.equal(ALLOWED['containers.backupStatus'], 'query')
	assert.equal(ALLOWED['containers.setBackupPlace'], 'mutation')
	assert.equal(ALLOWED['containers.movePreviousBackups'], 'mutation')
})

test('backup footers name the current destination folder after Customize', async () => {
	const hostVm = 'Backups are saved in Home → Backups → Machines, so you can see them in Files and copy them to another drive or a pool.'
	const hostContainer = 'A backup is a single file with the whole container (without its snapshots), kept on the computer that hosts this container.'
	const serverContainer = 'A backup is a single file with the whole container (without its snapshots), kept in My Own Data Center’s data folder on this server.'
	assert.equal(typeof vmBackupFooter, 'function')
	assert.equal(typeof containerBackupFooter, 'function')
	assert.equal(vmBackupFooter({customize: false}), hostVm)
	assert.equal(containerBackupFooter({customize: false, hostId: 'linux-1'}), hostContainer)
	assert.equal(containerBackupFooter({customize: false}), serverContainer)
	const destinations = [
		{id: 'server', name: 'This server'},
		{id: 'linux-1', name: 'Studio PC'},
	]
	assert.match(vmBackupFooter({customize: true, dest: 'server', destinations}), /Home → Backups → Machines/)
	assert.match(vmBackupFooter({customize: true, dest: 'linux-1', destinations}), /Studio PC/)
	assert.equal(/vms\/backups/.test(vmBackupFooter({customize: true, dest: 'linux-1', destinations})), false)
	assert.equal(/container-backups/.test(containerBackupFooter({customize: true, dest: 'server', destinations})), false)
	assert.match(containerBackupFooter({customize: true, dest: 'linux-1', destinations}), /Studio PC/)
	assert.equal(/container-backups/.test(containerBackupFooter({customize: true, dest: 'linux-1', destinations})), false)

	const vm = await readFile(new URL('../web/src/machines/page/VmMachinePage.tsx', import.meta.url), 'utf8')
	const container = await readFile(new URL('../web/src/containers/ContainerDetail.tsx', import.meta.url), 'utf8')
	const cards = await readFile(new URL('../web/src/machines/page/guestBackupCards.tsx', import.meta.url), 'utf8')
	const orch = await readFile(new URL('../web/src/fleet/orchestratorCards.tsx', import.meta.url), 'utf8')
	assert.match(vm, /vmBackupFooter\(/)
	assert.match(container, /containerBackupFooter\(/)
	assert.match(cards, /vmBackupFooter\(/)
	assert.match(cards, /containerBackupFooter\(/)
	assert.match(orch, /<GuestBackup /)
	assert.match(orch, /<ContainerBackup /)
})

test('an offline previous computer is named on the leftover notice', () => {
	const html = renderBackups({
		customize: true,
		previousOffline: true,
		notice: {text: '2 previous backups not moved', count: 2, offline: true},
		rows: [],
	})
	assert.match(html, /2 previous backups not moved/)
	assert.match(html, /The previous computer is off or not responding/)
	assert.match(html, />Move</)
})

test('Move stays available when the joined host is off and the previous destination is online', async () => {
	const html = renderBackups({
		customize: true,
		dest: 'linux-2',
		hostGone: true,
		previousOffline: false,
		notice: {text: '2 previous backups not moved', count: 2, offline: true},
		rows: [],
	})
	assert.match(html, /2 previous backups not moved/)
	assert.match(html, />Move</)
	assert.equal(/disabled=""[^>]*>Move</.test(html), false)
	assert.equal(/The previous computer is off or not responding/.test(html), false)

	const vm = await readFile(new URL('../web/src/machines/page/VmMachinePage.tsx', import.meta.url), 'utf8')
	const container = await readFile(new URL('../web/src/containers/ContainerDetail.tsx', import.meta.url), 'utf8')
	const cards = await readFile(new URL('../web/src/machines/page/guestBackupCards.tsx', import.meta.url), 'utf8')
	assert.match(vm, /previousOffline=\{status\.data\?\.previousOffline === true\}/)
	assert.match(container, /previousOffline=\{status\.data\?\.previousOffline === true\}/)
	assert.equal((cards.match(/previousOffline=\{status\.data\?\.previousOffline === true\}/g) ?? []).length, 2)
})

test('Restore is not offered when the host is gone', async () => {
	const html = renderBackups({
		hostGone: true,
		rows: [{id: 'b1', date: 'today', size: '1 MB'}],
	})
	assert.equal(/>Restore</.test(html), false)
	assert.match(html, /Delete/)

	const vm = await readFile(new URL('../web/src/machines/page/VmMachinePage.tsx', import.meta.url), 'utf8')
	const container = await readFile(new URL('../web/src/containers/ContainerDetail.tsx', import.meta.url), 'utf8')
	const cards = await readFile(new URL('../web/src/machines/page/guestBackupCards.tsx', import.meta.url), 'utf8')
	assert.match(vm, /hostGone=\{status\.data\?\.hostGone === true\}/)
	assert.match(container, /hostGone=\{status\.data\?\.hostGone === true\}/)
	assert.equal((cards.match(/hostGone=\{status\.data\?\.hostGone === true\}/g) ?? []).length, 2)
	assert.match(container, /hostGone \? null/)
	assert.match(cards, /hostGone \? null/)
	assert.match(vm, /leftoverMoveStarted\(/)
	assert.match(container, /leftoverMoveStarted\(/)
	assert.match(cards, /leftoverMoveStarted\(/)
})

test('VM Delete confirm names the current destination folder after Customize', async () => {
	const destinations = [
		{id: 'server', name: 'This server'},
		{id: 'linux-1', name: 'Studio PC'},
	]
	assert.equal(typeof vmBackupDeleteBody, 'function')
	assert.match(vmBackupDeleteBody({customize: false}), /Home → Backups → Machines/)
	assert.match(vmBackupDeleteBody({customize: true, dest: 'server', destinations}), /Home → Backups → Machines/)
	assert.match(vmBackupDeleteBody({customize: true, dest: 'linux-1', destinations}), /Studio PC/)
	assert.equal(/vms\/backups/.test(vmBackupDeleteBody({customize: true, dest: 'linux-1', destinations})), false)
	assert.equal(/Home → Backups → Machines/.test(vmBackupDeleteBody({customize: true, dest: 'linux-1', destinations})), false)

	const vm = await readFile(new URL('../web/src/machines/page/VmMachinePage.tsx', import.meta.url), 'utf8')
	const cards = await readFile(new URL('../web/src/machines/page/guestBackupCards.tsx', import.meta.url), 'utf8')
	assert.match(vm, /vmBackupDeleteBody\(/)
	assert.match(cards, /vmBackupDeleteBody\(/)
	assert.equal(/Delete this backup\?', body: 'Its files are deleted from Home → Backups → Machines/.test(vm), false)
	assert.equal(/Delete this backup\?', body: 'Its files are deleted from Home → Backups → Machines/.test(cards), false)
})

test('backup notes use a labeled field', async () => {
	const src = await readFile(new URL('../web/src/machines/page/BackupsSection.tsx', import.meta.url), 'utf8')
	assert.match(src, /label="Notes"/)
	assert.equal(/<input className="field" aria-label="Notes"/.test(src), false)
})

test('container backup lists keep refreshing after leftover Move', async () => {
	const container = await readFile(new URL('../web/src/containers/ContainerDetail.tsx', import.meta.url), 'utf8')
	const cards = await readFile(new URL('../web/src/machines/page/guestBackupCards.tsx', import.meta.url), 'utf8')
	assert.match(container, /containers\.backups[\s\S]*refetchInterval: c\.job === 'backing up' \? 3000 : 15_000/)
	assert.match(cards, /containers\.backups[\s\S]*refetchInterval: container\.job === 'backing up' \? 3000 : 15_000/)
})

test('turning Customize on uses a listed online destination when the host is offline', async () => {
	const destinations = [
		{id: 'server', name: 'This server'},
		{id: 'linux-1', name: 'Studio PC'},
	]
	assert.equal(customizeOnDest('linux-2', destinations), 'server')
	assert.equal(customizeOnDest('linux-2', destinations, 'linux-2'), 'server')
	assert.equal(customizeOnDest('linux-1', destinations), 'linux-1')
	assert.equal(customizeOnDest('server', destinations), 'server')
	assert.equal(customizeOnDest(undefined, destinations), 'server')
	const vm = await readFile(new URL('../web/src/machines/page/VmMachinePage.tsx', import.meta.url), 'utf8')
	const container = await readFile(new URL('../web/src/containers/ContainerDetail.tsx', import.meta.url), 'utf8')
	const cards = await readFile(new URL('../web/src/machines/page/guestBackupCards.tsx', import.meta.url), 'utf8')
	assert.match(vm, /customizeOnDest\(status\.data\?\.dest, status\.data\?\.destinations\)/)
	assert.match(container, /customizeOnDest\(status\.data\?\.dest \|\| host, status\.data\?\.destinations, host\)/)
	assert.equal((cards.match(/customizeOnDest\(/g) ?? []).length, 2)
	assert.equal(/dest: customize \? status\.data\?\.dest \|\|/.test(vm), false)
	assert.equal(/dest: customize \? status\.data\?\.dest \|\| host/.test(container), false)
})

test('Files lists joined backup transfers and Machines lists guest backup transfers', async () => {
	const files = await readFile(new URL('../web/src/screens/Files.tsx', import.meta.url), 'utf8')
	const machines = await readFile(new URL('../web/src/screens/Machines.tsx', import.meta.url), 'utf8')
	const jobs = await readFile(new URL('../web/src/transfers/TransferJobs.tsx', import.meta.url), 'utf8')
	assert.match(files, /TransferJobs kinds=\{\["file", "upload", "clip", "backup"\]\}/)
	assert.match(files, /backupScope="files"/)
	assert.match(machines, /TransferJobs kinds=\{\['guest', 'backup'\]\}/)
	assert.match(machines, /backupScope="machines"/)
	assert.match(jobs, /backupScope/)
	assert.match(jobs, /job\.kind !== 'backup' \|\| job\.scope === backupScope \|\| \(backupScope === 'machines' && job\.scope !== 'files'\)/)
})
