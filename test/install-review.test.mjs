import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {test} from 'node:test'

import {appPermissions, folderAllowed} from '../omarchyd/apps.mjs'
import {cardAction} from '../web/src/assistant.ts'
import {accessSignature, accessSignatureMatches, folderAccessNote, folderFieldError, folderPathOk, folderPlaceMode, installNeedsReview, installReviewNext, libraryLines, reviewFolderPaths, reviewInstallInput} from '../web/src/installReview.ts'

const home = '/home/chris'
const perm = (id) => ({id, label: id, detail: '', what: [], appId: 'jellyfin', appName: 'Jellyfin'})

test('a plain install needs no review', () => {
	assert.equal(installNeedsReview(null), false)
	assert.equal(installNeedsReview({requiredFolders: [], gpuAccess: false, alsoInstalls: [{id: 'dep', name: 'Dep'}]}), false)
	assert.equal(installNeedsReview({requiredFolders: [], gpuAccess: false, permissions: [perm('containers')]}), true)
	assert.equal(installNeedsReview({requiredFolders: [], gpuAccess: false, setup: [{appId: 'tailscale', appName: 'Tailscale', command: 'x'}]}), true)
	assert.equal(installNeedsReview({requiredFolders: [], gpuAccess: false, folders: [{appId: 'jellyfin', appName: 'Jellyfin', id: 'media', label: 'Media', detail: '', suggest: null}]}), true)
})

test('the install button sends the access the person allowed', () => {
	const review = {requiredFolders: [], gpuAccess: false, permissions: [perm('containers'), perm('devices')], home}
	assert.equal(reviewInstallInput(review, false, {}), null)
	assert.deepEqual(reviewInstallInput(review, true, {}), {grant: ['containers', 'devices']})
	assert.equal(reviewInstallInput({...review, permissions: [perm('refused')]}, true, {}), null)
	assert.equal(reviewInstallInput({requiredFolders: [], gpuAccess: false, setup: [{appId: 'tailscale', appName: 'Tailscale', command: 'x'}], home}, true, {}), null)
})

test('a folder stays inside the app unless the person picks one in their home', () => {
	const folder = {appId: 'jellyfin', appName: 'Jellyfin', id: 'media', label: 'Media', detail: '', suggest: `${home}/Videos`}
	const review = {requiredFolders: [], gpuAccess: false, folders: [folder], home}
	assert.deepEqual(reviewInstallInput(review, true, {}), {})
	assert.deepEqual(reviewInstallInput(review, true, {'jellyfin/media': `${home}/Videos`}), {folders: [{appId: 'jellyfin', id: 'media', path: `${home}/Videos`}]})
	assert.equal(reviewInstallInput(review, true, {'jellyfin/media': `${home}/.ssh`}), null)
})

test('an install card keeps the app id and drops grant', () => {
	const card = cardAction({
		id: 'a',
		status: 'pending',
		kind: 'rpc',
		toolName: 'apps_install',
		title: 'Install Jellyfin',
		detail: '',
		rpc: {path: 'apps.install', input: {appId: 'jellyfin', grant: ['containers']}},
	})
	assert.equal(card.appId, 'jellyfin')
	assert.equal(JSON.stringify(card).includes('grant'), false)
	assert.equal(JSON.stringify(card).includes('containers'), false)
})

test('an install card keeps the app id when the card is read twice', () => {
	const once = cardAction({
		id: 'a',
		status: 'pending',
		kind: 'rpc',
		toolName: 'apps_install',
		title: 'Install Jellyfin',
		detail: '',
		rpc: {path: 'apps.install', input: {appId: 'jellyfin'}},
	})
	const twice = cardAction(once)
	assert.equal(twice.appId, 'jellyfin')
})

test('the assistant reuses the store review and cancel rejects the install', async () => {
	const assistant = await readFile(new URL('../web/src/screens/Assistant.tsx', import.meta.url), 'utf8')
	const store = await readFile(new URL('../web/src/screens/Store.tsx', import.meta.url), 'utf8')
	const review = await readFile(new URL('../web/src/beforeInstall.tsx', import.meta.url), 'utf8')
	assert.match(assistant, /BeforeInstall/)
	assert.match(assistant, /installReviewNext/)
	assert.match(assistant, /setInstallGate\(null\)[\s\S]*assistant\.reject/)
	assert.match(assistant, /void decide\(gate\.actionId, 'assistant\.approve', input\)/)
	assert.match(store, /<BeforeInstall/)
	assert.match(review, /I understand\. Allow this/)
	assert.doesNotMatch(store, /I understand\. Allow this/)
})

test('a failed install review stays pending and does not approve', async () => {
	const plain = {requiredFolders: [], gpuAccess: false}
	assert.deepEqual(installReviewNext('Install Notes', {ok: true, review: plain}), {next: 'approve'})
	assert.deepEqual(installReviewNext('Install Jellyfin', {ok: true, review: {...plain, permissions: [perm('containers')]}}), {next: 'ask', appName: 'Jellyfin'})
	assert.deepEqual(installReviewNext('Install ', {ok: true, review: {...plain, gpuAccess: true}}), {next: 'ask', appName: 'this app'})
	const failed = installReviewNext('Install Notes', {ok: false, error: new Error('Store is offline')})
	assert.deepEqual(failed, {next: 'pending', message: 'Store is offline'})
	assert.notEqual(failed.next, 'approve')
	assert.equal('grant' in failed, false)
	assert.deepEqual(installReviewNext('Install Notes', {ok: false, error: new Error('   ')}), {next: 'pending', message: 'Couldn’t check what this app needs'})
	assert.deepEqual(installReviewNext('Install Notes', {ok: false, error: 'nope'}), {next: 'pending', message: 'Couldn’t check what this app needs'})

	const assistant = await readFile(new URL('../web/src/screens/Assistant.tsx', import.meta.url), 'utf8')
	const fn = assistant.slice(assistant.indexOf('const maybeReview'), assistant.indexOf('const cancelInstall'))
	const caught = fn.match(/catch \(err\) \{([\s\S]*?)\n\t\t\}/)
	assert.ok(caught, 'review failure is caught')
	assert.doesNotMatch(caught[1], /approve|decide/)
	assert.match(fn, /step\.next === 'pending'[\s\S]*setTurnError\(step\.message\)[\s\S]*return/)
	assert.match(fn, /step\.next === 'approve'[\s\S]*decide\(action\.id, 'assistant\.approve'\)/)
	assert.doesNotMatch(fn, /decide\(action\.id, 'assistant\.approve',/)
})

test('a folder on another disk is a valid choice, and it asks to read that folder', () => {
	assert.equal(folderPathOk('/mnt/media/movies', home), true)
	assert.equal(folderPathOk('/mnt/media/movies/', home), true)
	assert.equal(folderAllowed('/mnt/media/movies', home), true)
	for (const blocked of ['/etc/cron.d', '/var/lib/docker', '/usr/share', '/root/x', '/home/eve/movies', '/mnt/media/../etc', '/mnt/media//movies']) {
		assert.equal(folderPathOk(blocked, home), false, blocked)
	}
	const text = 'services:\n  web:\n    image: x\n    volumes:\n      - /mnt/media/movies:/movies\n'
	const perms = appPermissions(text, {
		home,
		cwd: '/tmp/app',
		allowed: ['/tmp/app', '/mnt/media/movies'],
		ask: ['/mnt/media/movies'],
		expand: (v) => v,
	})
	const hostFiles = perms.find((p) => p.id === 'host-files')
	assert.ok(hostFiles, 'an outside folder is named in the folder grant')
	assert.ok(hostFiles.what.includes('/mnt/media/movies'))
	const own = appPermissions(text, {home, cwd: '/tmp/app', allowed: ['/tmp/app', '/mnt/media/movies'], expand: (v) => v})
	assert.equal(own.some((p) => p.id === 'host-files'), false)
})

test('folderPathOk rejects home itself, double slashes, and dot segments while allowing dots inside names', () => {
	assert.equal(folderPathOk(null, home), true)
	assert.equal(folderPathOk(undefined, home), true)
	const cases = [
		['/home/chris', false],
		['/home/chris/', false],
		['/home/chris///', false],
		['/home/chris//media', false],
		['/home/chris/Media/', true],
		['/home/chris/my..folder', true],
		['/home/chris/..', false],
		['/home/chris/a/../b', false],
		['/home/chris/.', false],
		['/home/chris/.ssh', false],
		['/home/chris/a/.git', false],
		['/etc', false],
		['', false],
		['   ', false],
	]
	for (const [p, expected] of cases) {
		assert.equal(folderPathOk(p, home), expected, p)
		assert.equal(folderAllowed(p, home), expected, `folderAllowed(${p})`)
	}
	const folder = {appId: 'jellyfin', appName: 'Jellyfin', id: 'media', label: 'Media', detail: '', suggest: null}
	const review = {requiredFolders: [], gpuAccess: false, folders: [folder], home}
	assert.equal(reviewInstallInput(review, true, {'jellyfin/media': '/home/chris/'}), null)
	assert.equal(reviewInstallInput(review, true, {'jellyfin/media': '/home/chris//media'}), null)
	assert.deepEqual(reviewInstallInput(review, true, {'jellyfin/media': '/home/chris/my..folder'}), {folders: [{appId: 'jellyfin', id: 'media', path: '/home/chris/my..folder'}]})
})

test('each folder offers On another disk, and that path is sent with the install', async () => {
	assert.equal(folderPlaceMode(null, home), 'inside')
	assert.equal(folderPlaceMode(undefined, home), 'inside')
	assert.equal(folderPlaceMode(`${home}/Videos`, home), 'home')
	assert.equal(folderPlaceMode(`${home}/Videos/`, home), 'home')
	assert.equal(folderPlaceMode('', home), 'disk')
	assert.equal(folderPlaceMode('/mnt/media/movies', home), 'disk')
	assert.equal(folderFieldError('home', `${home}/.ssh`, home), `Pick a folder inside ${home} (not a hidden one).`)
	assert.equal(folderFieldError('disk', '/etc/cron.d', home), 'Type a folder that already exists. System folders are not allowed.')
	assert.equal(folderFieldError('disk', '/mnt/media/movies', home), undefined)
	assert.equal(folderFieldError('inside', null, home), undefined)
	assert.equal(folderAccessNote(true), 'path exists and is accessible')
	assert.equal(folderAccessNote(false), 'path does not exist or is not accessible')
	assert.equal(folderAccessNote(undefined), undefined)
	const folder = {appId: 'jellyfin', appName: 'Jellyfin', id: 'media', label: 'Media', detail: '', suggest: `${home}/Videos`}
	const review = {requiredFolders: [], gpuAccess: false, folders: [folder], home}
	assert.deepEqual(reviewInstallInput(review, true, {'jellyfin/media': '/mnt/media/movies'}), {folders: [{appId: 'jellyfin', id: 'media', path: '/mnt/media/movies'}]})
	const open = {appId: 'jellyfin', id: 'media', path: '/mnt/media/movies', ok: true}
	assert.deepEqual(reviewInstallInput({...review, folderChecks: [open]}, true, {'jellyfin/media': '/mnt/media/movies'}), {folders: [{appId: 'jellyfin', id: 'media', path: '/mnt/media/movies'}]})
	assert.equal(reviewInstallInput({...review, folderChecks: [{...open, ok: false}]}, true, {'jellyfin/media': '/mnt/media/movies'}), null)
	assert.deepEqual(reviewInstallInput({...review, folderChecks: [{appId: 'jellyfin', id: 'media', path: `${home}/Videos`, ok: false}]}, true, {'jellyfin/media': `${home}/Videos`}), {folders: [{appId: 'jellyfin', id: 'media', path: `${home}/Videos`}]})
	assert.equal(reviewInstallInput(review, true, {'jellyfin/media': ''}), null)
	const sheet = await readFile(new URL('../web/src/beforeInstall.tsx', import.meta.url), 'utf8')
	assert.match(sheet, /On another disk/)
	assert.match(sheet, /folderPlaceMode\(/)
	assert.match(sheet, /folderFieldError\(/)
	assert.match(sheet, /folderAccessNote\(/)
	assert.match(sheet, /hint=\{message\.hint\}/)
	assert.doesNotMatch(sheet, /checked=\{value != null\}/)
	const folderAt = sheet.indexOf('On another disk')
	const askAt = sheet.indexOf('className="access-ask"')
	const installAt = sheet.indexOf('className="btn primary block"')
	assert.ok(folderAt > 0 && askAt > folderAt && installAt > askAt, 'the extra-access warning sits above Install, after the path')
	assert.match(sheet, /!review\.isPlaceholderData/)
	const dataSrc = await readFile(new URL('../web/src/data.ts', import.meta.url), 'utf8')
	assert.match(dataSrc, /queryKey\[1\] === appId && previousQuery\?\.queryKey\[3\] === \(target \?\? ''\) \? previous : undefined/)
})

test('an untouched home suggestion is checked, and inside or a typed path replaces it', async () => {
	const videos = {appId: 'jellyfin', id: 'videos_dir', suggest: `${home}/Videos`, initial: 'home'}
	const media = {appId: 'jellyfin', id: 'media', suggest: `${home}/Media`}
	const folders = [videos, media]
	assert.deepEqual(reviewFolderPaths({}, folders, home), [{appId: 'jellyfin', id: 'videos_dir', path: `${home}/Videos`}])
	assert.deepEqual(reviewFolderPaths({'jellyfin/videos_dir': null}, folders, home), [])
	assert.deepEqual(reviewFolderPaths({'jellyfin/videos_dir': `${home}/Movies/`}, folders, home), [{appId: 'jellyfin', id: 'videos_dir', path: `${home}/Movies`}])
	assert.deepEqual(reviewFolderPaths({'jellyfin/videos_dir': `${home}/.ssh`}, folders, home), [])
	assert.deepEqual(reviewFolderPaths({'jellyfin/media': '/mnt/media/movies'}, folders, home), [
		{appId: 'jellyfin', id: 'videos_dir', path: `${home}/Videos`},
		{appId: 'jellyfin', id: 'media', path: '/mnt/media/movies'},
	])
	assert.deepEqual(reviewFolderPaths({}, [{...videos, suggest: null}], home), [])
	assert.deepEqual(reviewFolderPaths({}, undefined, home), [])
	const sheet = await readFile(new URL('../web/src/beforeInstall.tsx', import.meta.url), 'utf8')
	assert.match(sheet, /reviewFolderPaths\(placed, review\.data\?\.folders, review\.data\?\.home\)/)
})

test('a library folder starts in your home, and inside or another disk is an explicit choice', async () => {
	const folder = {appId: 'jellyfin', appName: 'Jellyfin', id: 'videos_dir', label: 'Videos', detail: '', suggest: `${home}/Videos`, initial: 'home'}
	const review = {requiredFolders: [], gpuAccess: false, folders: [folder], home}
	assert.deepEqual(reviewInstallInput(review, true, {}), {folders: [{appId: 'jellyfin', id: 'videos_dir', path: `${home}/Videos`}]})
	assert.deepEqual(reviewInstallInput(review, true, {'jellyfin/videos_dir': null}), {folders: [{appId: 'jellyfin', id: 'videos_dir', inside: true}]})
	assert.deepEqual(reviewInstallInput(review, true, {'jellyfin/videos_dir': '/mnt/media/movies'}), {folders: [{appId: 'jellyfin', id: 'videos_dir', path: '/mnt/media/movies'}]})
	assert.deepEqual(libraryLines({VIDEOS_DIR: '/mnt/media/movies/', MUSIC_DIR: `${home}/Music`}), [
		['Videos', '/mnt/media/movies'],
		['Music', `${home}/Music`],
	])
	const sheet = await readFile(new URL('../web/src/beforeInstall.tsx', import.meta.url), 'utf8')
	const page = await readFile(new URL('../web/src/AppSheet.tsx', import.meta.url), 'utf8')
	assert.match(sheet, /initial === 'home'/)
	assert.match(sheet, /useInstallReview\(appId,/)
	assert.match(page, /libraryLines\(/)
})

test('a bound store names its machine, and the confirmation waits for a choice', async () => {
	const store = await readFile(new URL('../web/src/screens/Store.tsx', import.meta.url), 'utf8')
	const review = await readFile(new URL('../web/src/beforeInstall.tsx', import.meta.url), 'utf8')
	const desk = await readFile(new URL('../web/src/desktop/Desktop.tsx', import.meta.url), 'utf8')
	assert.match(store, /bound \? `App Store for \$\{bound\.name\}` : 'App Store'/)
	assert.match(store, /const machineName = bound\?\.name \|\| chosen\?\.name \|\| ''/)
	assert.doesNotMatch(store, /store-install-on/)
	assert.doesNotMatch(store, /preferredTarget/)
	assert.doesNotMatch(store, /Change the target at the top/)
	assert.match(store, /installAsksForMachine\(/)
	assert.match(store, /pickerInstallTargets\(/)
	assert.match(store, /filterInstallTargets\(/)
	assert.doesNotMatch(store, /showChooser \?/)
	assert.doesNotMatch(store, /<Icon name="back" size=\{16\} \/> Back/)
	assert.match(store, /<FilterBar/)
	assert.match(store, /No machines match\./)
	assert.match(store, /machineName !== ''/)
	assert.match(store, /machineName=\{machineName\}/)
	assert.match(review, /will be installed on \{machineName \|\| 'your server'\}/)
	assert.match(review, /Install \$\{appName\}\$\{machineName \? ` on \$\{machineName\}` : ''\}/)
	assert.match(desk, /return name \? `App Store for \$\{name\}` : SYS\.store\.title/)
})

test('extra access stays checked only for the same permissions and typed paths', async () => {
	const host = (what) => ({id: 'host-files', label: 'Files', what, appId: 'jellyfin'})
	const devices = {id: 'devices', what: ['/dev/dri'], appName: 'Jellyfin'}
	const folders = {'jellyfin/media': '/mnt/media/movies'}
	const signed = accessSignature([host(['/mnt/media/movies']), devices], folders)
	assert.equal(accessSignatureMatches(null, signed), false)
	assert.equal(accessSignatureMatches(undefined, signed), false)
	assert.equal(accessSignatureMatches(signed, accessSignature([devices, host(['/mnt/media/movies'])], {'jellyfin/media': '/mnt/media/movies'})), true)
	assert.equal(accessSignatureMatches(accessSignature([host(['/b', '/a'])], {}), accessSignature([{id: 'host-files', what: ['/a', '/b']}], {})), true)
	assert.equal(accessSignatureMatches(accessSignature([{id: 'containers'}], {}), accessSignature([{id: 'containers', what: []}], {})), true)
	assert.equal(accessSignature([host(['/mnt/media'])], {b: '/b', a: '/a'}), accessSignature([host(['/mnt/media'])], {a: '/a', b: '/b'}))
	assert.equal(accessSignatureMatches(signed, accessSignature([host(['/mnt/media/movies'])], folders)), false)
	assert.equal(accessSignatureMatches(signed, accessSignature([host(['/mnt/media/tv']), devices], folders)), false)
	assert.equal(accessSignatureMatches(signed, accessSignature([host(['/mnt/media/movies']), devices], {'jellyfin/media': '/mnt/media/tv'})), false)
	assert.equal(accessSignatureMatches(signed, accessSignature([host(['/mnt/media/movies']), devices], {'jellyfin/media': '/mnt/media/movies/'})), false)
	assert.equal(accessSignatureMatches(accessSignature([host(['/mnt/old'])], {'jellyfin/media': null}), accessSignature([host(['/mnt/old'])], {'jellyfin/media': '/mnt/old'})), false)
	const onScreen = accessSignature([host(['/mnt/old'])], {'jellyfin/media': '/mnt/new'})
	const arrived = accessSignature([host(['/mnt/new'])], {'jellyfin/media': '/mnt/new'})
	assert.equal(accessSignatureMatches(onScreen, arrived), false)
	assert.equal(accessSignatureMatches(onScreen, accessSignature([host(['/mnt/old'])], {'jellyfin/media': '/mnt/new'})), true)
	const sheet = await readFile(new URL('../web/src/beforeInstall.tsx', import.meta.url), 'utf8')
	assert.match(sheet, /accessSignature\(access, placed\)/)
	assert.match(sheet, /accessSignatureMatches\(consentAt, signature\)/)
	assert.match(sheet, /setConsentAt\(e\.target\.checked \? signature : null\)/)
	assert.match(sheet, /setConsentAt\(null\)/)
	assert.match(sheet, /!review\.isPlaceholderData/)
	assert.match(sheet, /reviewInstallInput\(data, allowed, placed, enableOidc\)/)
	assert.doesNotMatch(sheet, /setAllowed/)
})

test('store install review stays open until the install request succeeds', async () => {
	const store = await readFile(new URL('../web/src/screens/Store.tsx', import.meta.url), 'utf8')
	assert.match(store, /onSuccess:\s*\(\)\s*=>\s*setPage\('about'\)/)
	assert.doesNotMatch(store, /onSuccess:\s*\(\)\s*=>\s*onClose\(\)/)
})
