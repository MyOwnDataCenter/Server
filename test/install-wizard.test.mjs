import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {test} from 'node:test'

import {configuredGuestCapacity, mergeCapacity, serverCapacity, storageFit, storageFitText, swarmCapacity} from '../web/src/fleet/installFit.ts'
import {destinationCanContinue, installHasSettings, installListsSettled, installWizardDepth, installWizardMove, installWizardPages, installWizardSettle, keepSettingsStep, settingsAfterMachine} from '../web/src/fleet/installWizard.ts'

const GiB = 1024 * 1024 * 1024

test('storage is enough at twice the download, tight above the download, and short under it', () => {
	assert.equal(storageFit(2000, 1000), 'enough')
	assert.equal(storageFit(1999, 1000), 'tight')
	assert.equal(storageFit(1000, 1000), 'tight')
	assert.equal(storageFit(999, 1000), 'short')
	assert.equal(storageFit(0, 1000), 'short')
	assert.equal(storageFit(null, 1000), 'unknown')
	assert.equal(storageFit(5000, null), 'unknown')
	assert.equal(storageFit(5000, 0), 'unknown')
	assert.equal(storageFitText('enough', true), 'Likely enough room')
	assert.equal(storageFitText('tight', true), 'Tight. The download is close to the free space.')
	assert.equal(storageFitText('short', true), 'Looks short. Free space is under the download size.')
	assert.equal(storageFitText('unknown', false), 'This listing doesn’t say a download size.')
	assert.equal(storageFitText('unknown', true), 'Free space isn’t known yet.')
})

test('a machine’s cores and memory are what it has, and a virtual machine’s free space waits for its connector', () => {
	assert.deepEqual(serverCapacity({threads: 8, memoryBytes: 16 * GiB, freeBytes: 40e9}), {cores: 8, memoryBytes: 16 * GiB, freeBytes: 40e9})
	assert.deepEqual(serverCapacity({threads: 0, memoryBytes: 0, freeBytes: 0}), {cores: null, memoryBytes: null, freeBytes: 0})
	assert.deepEqual(
		swarmCapacity({cores: 4, mem: {total: 8 * GiB, used: GiB}, disks: [{mount: '/home', total: 100, used: 10}, {mount: '/', total: 1000, used: 400}]}),
		{cores: 4, memoryBytes: 8 * GiB, freeBytes: 600},
	)
	assert.deepEqual(configuredGuestCapacity({cores: 2, memoryMb: 2048}), {cores: 2, memoryBytes: 2048 * 1024 * 1024, freeBytes: null})
	assert.deepEqual(
		mergeCapacity(swarmCapacity({disks: [{mount: '/', total: 500, used: 100}]}), configuredGuestCapacity({cores: 2, memoryGb: 4})),
		{cores: 2, memoryBytes: 4 * GiB, freeBytes: 400},
	)
	assert.deepEqual(mergeCapacity(swarmCapacity(null), configuredGuestCapacity({cores: 2, memoryGb: 4})), configuredGuestCapacity({cores: 2, memoryGb: 4}))
})

test('settings are a page only when the app asks for something, and back skips a page that is not there', () => {
	assert.deepEqual(installWizardPages(false), ['about', 'destination', 'install'])
	assert.deepEqual(installWizardPages(true), ['about', 'destination', 'settings', 'install'])
	assert.equal(installWizardMove(installWizardPages(false), 'destination', 1), 'install')
	assert.equal(installWizardMove(installWizardPages(true), 'destination', 1), 'settings')
	assert.equal(installWizardMove(installWizardPages(true), 'install', -1), 'settings')
	assert.equal(installWizardMove(installWizardPages(false), 'install', -1), 'destination')
	assert.equal(installWizardMove(installWizardPages(false), 'about', -1), 'about')
	const three = installWizardPages(false)
	assert.equal(installWizardDepth(three, 'install', 'about'), 2)
	assert.equal(installWizardDepth(three, 'install', 'destination'), 1)
	assert.equal(installWizardDepth(three, 'install', 'install'), 0)
	assert.equal(installWizardDepth(three, 'destination', 'install'), null)
	assert.equal(installWizardDepth(installWizardPages(true), 'install', 'about'), null)
	assert.equal(installHasSettings(null), false)
	assert.equal(installHasSettings({requiredFolders: [], gpuAccess: false, alsoInstalls: [{id: 'dep', name: 'Dep'}]}), false)
	assert.equal(installHasSettings({requiredFolders: [], gpuAccess: false, oidc: {supported: true, mode: 'auto', issuerUrl: 'https://id.example', defaultOn: false}}), true)
	assert.equal(installHasSettings({requiredFolders: [{id: 'media', name: 'Media', note: null, defaultSourcePath: '/mnt', readOnly: true}], gpuAccess: false}), true)
})

test('back leaves a settings step that is no longer in the wizard', () => {
	const pages = installWizardPages(false)
	assert.equal(installWizardSettle(pages, 'settings'), 'destination')
	assert.equal(installWizardMove(pages, 'settings', -1), 'destination')
	assert.equal(installWizardDepth(pages, installWizardSettle(pages, 'settings'), 'destination'), 0)
})

test('next stays off until the install review succeeds', () => {
	assert.equal(destinationCanContinue(true, 'success'), true)
	assert.equal(destinationCanContinue(true, 'error'), false)
	assert.equal(destinationCanContinue(true, 'pending'), false)
	assert.equal(destinationCanContinue(false, 'success'), false)
})

test('a failed machine list still lets this server take the install', () => {
	assert.equal(installListsSettled(true, true), false)
	assert.equal(installListsSettled(true, false), false)
	assert.equal(installListsSettled(false, false), true)
})

test('a failed review poll keeps the settings step', () => {
	assert.equal(keepSettingsStep(true, false, false, false), true)
	assert.equal(keepSettingsStep(false, false, true, true), true)
	assert.equal(keepSettingsStep(true, false, true, false), false)
	assert.equal(keepSettingsStep(true, true, false, true), false)
	assert.equal(keepSettingsStep(false, true, true, true), true)
})

test('another machine starts its settings over', () => {
	const changed = settingsAfterMachine(true, 'vm-a', 'vm-b', false, true)
	assert.deepEqual(changed, {machine: 'vm-b', kept: false, clearChoice: true})
	assert.deepEqual(settingsAfterMachine(changed.kept, changed.machine, 'vm-b', false, true), {machine: 'vm-b', kept: false, clearChoice: false})
	assert.deepEqual(settingsAfterMachine(true, 'vm-b', 'vm-b', false, true), {machine: 'vm-b', kept: true, clearChoice: false})
	assert.deepEqual(settingsAfterMachine(false, 'vm-b', 'vm-b', true, true), {machine: 'vm-b', kept: true, clearChoice: false})
	assert.deepEqual(settingsAfterMachine(true, 'vm-a', 'vm-b', true, true), {machine: 'vm-b', kept: true, clearChoice: true})
})

test('each install step is its own square and earlier windows stay partly in view', async () => {
	const store = await readFile(new URL('../web/src/screens/Store.tsx', import.meta.url), 'utf8')
	const css = await readFile(new URL('../web/src/styles.css', import.meta.url), 'utf8')
	assert.match(store, /installWizardPages\(/)
	assert.match(store, /installWizardDepth\(/)
	assert.match(store, /Install Now/)
	assert.match(store, /className="store-wizard"/)
	assert.match(store, /store-wizard-frame/)
	assert.match(store, /<Sheet bare/)
	assert.match(store, /className="round-btn" aria-label="Back"/)
	assert.doesNotMatch(store, /icon-btn" aria-label="Back"/)
	const ui = await readFile(new URL('../web/src/ui.tsx', import.meta.url), 'utf8')
	assert.match(ui, /className="round-btn" aria-label="Close"/)
	assert.match(store, /stack-enter/)
	assert.match(store, /stack-exit/)
	assert.match(css, /html\.desk-mode > body > \.sheet\.store-wizard-stage/)
	assert.match(css, /overflow: visible/)
	assert.match(css, /aspect-ratio:\s*1/)
	assert.match(css, /min\(92cqw, 560px\)/)
	assert.match(css, /orientation: landscape/)
	assert.match(css, /min\(88cqw, 840px\)/)
	assert.doesNotMatch(css, /translateX\(15%\)/)
	assert.match(css, /store-recede-0-1/)
	assert.match(css, /translate3d\(-20%, 8%, -110px\)/)
	assert.match(css, /translate3d\(-30%, 14%, -220px\)/)
	assert.match(css, /max\(-4cqw, -24px\)/)
	assert.match(css, /max\(-4cqw, -36px\)/)
	assert.match(css, /\.depth-1,\n[\s\S]*?pointer-events: auto/)
	assert.match(css, /\.store-wizard-frame \.sheet-head > \.app-icon \{\n\tflex: 1 1 72px/)
	assert.match(store, /installListsSettled\(/)
	assert.doesNotMatch(store, /machines\.isSuccess && computers\.isSuccess/)
	assert.match(store, /settingsAfterMachine\(/)
	assert.doesNotMatch(store, /settingsMachine/)
	assert.match(store, /readyInstallCount\(/)
	assert.doesNotMatch(store, /installAsksForMachine\(false, targets\.length\)/)
	assert.match(store, /keepStartedChoice\(/)
	assert.match(store, /showInstallPicker\(/)
	assert.match(store, /installWizardSettle\(/)
	assert.match(store, /preview\.refetch\(\)/)
	assert.match(store, /store-wizard-nav \.btn:not\(\[disabled\]\)/)
	assert.match(css, /animation-direction: reverse/)
	assert.match(css, /760ms/)
	assert.doesNotMatch(css, /store-slide-in/)
	assert.doesNotMatch(css, /store-wipe-forward/)
	assert.doesNotMatch(store, /setReviewing/)
	assert.doesNotMatch(store, /scrollIntoView/)
})
