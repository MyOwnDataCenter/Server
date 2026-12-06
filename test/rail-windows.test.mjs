import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {test} from 'node:test'

import {
	collectRailDialogDescendants,
	computeRailSecondaryPlacement,
	isPortalDialogClass,
	matchRailSecondaryParent,
	pickRailCloseFocusTarget,
} from '../web/src/desktop/railWindows.ts'

const WORK_AREA = {x: 74, y: 34, w: 1366, h: 866}

const BASE_WINS = [
	{
		id: 'win-code',
		kind: 'rail',
		z: 14,
		min: false,
		workspace: 1,
		x: 120,
		y: 80,
		w: 1120,
		h: 740,
		payload: {rail: {address: '0x55a100000010', title: 'VS Code', appId: 'code', class: 'Code', hasIcon: true, pid: 4001}},
	},
	{
		id: 'win-chrome',
		kind: 'rail',
		z: 18,
		min: false,
		workspace: 2,
		x: 200,
		y: 100,
		w: 1080,
		h: 720,
		payload: {rail: {address: '0x55a100000020', title: 'Chromium', appId: 'chromium', class: 'chromium', hasIcon: true, pid: 5002}},
	},
	{
		id: 'win-min',
		kind: 'rail',
		z: 25,
		min: true,
		workspace: 1,
		x: 100,
		y: 60,
		w: 1000,
		h: 700,
		payload: {rail: {address: '0x55a100000030', title: 'GIMP', appId: 'gimp', class: 'gimp', hasIcon: true, pid: 6003}},
	},
]

test('matchRailSecondaryParent matches by PID, class, and workspace-aware portal fallback without cached railMonWs', () => {
	// Stale hyprland.status cache (cachedRailWs = undefined) still matches via backend-enriched onRail: true
	const byPid = matchRailSecondaryParent(
		{address: '0x55a1000000aa', workspace: '11', class: '', title: 'Unsaved Changes', onRail: true, pid: 4001},
		BASE_WINS,
	)
	assert.equal(byPid?.parent.id, 'win-code')
	assert.equal(byPid?.matchKind, 'pid')

	// Multi-process child dialog matches by class when PID differs
	const byClass = matchRailSecondaryParent(
		{address: '0x55a1000000bb', workspace: '11', class: 'code', title: 'Open Workspace', onRail: true, pid: 9999},
		BASE_WINS,
	)
	assert.equal(byClass?.parent.id, 'win-code')
	assert.equal(byClass?.matchKind, 'class')

	// In GNOME shell (single workspace), portal attaches to highest-z visible RAIL window (ignoring minimized higher-z window)
	const portalGnome = matchRailSecondaryParent(
		{address: '0x55a1000000cc', workspace: '11', class: 'xdg-desktop-portal-gtk', title: 'Save File', onRail: true, pid: 7777},
		BASE_WINS,
		{hyprShell: false},
	)
	assert.equal(portalGnome?.parent.id, 'win-chrome')
	assert.equal(portalGnome?.matchKind, 'portal')

	// In Hyprland shell on workspace 1, portal attaches to VS Code on workspace 1 (NOT Chromium on hidden workspace 2)
	const portalHypr = matchRailSecondaryParent(
		{address: '0x55a1000000c2', workspace: '11', class: 'xdg-desktop-portal-gtk', title: 'Save File', onRail: true, pid: 7777},
		BASE_WINS,
		{hyprShell: true, activeWorkspace: 1},
	)
	assert.equal(portalHypr?.parent.id, 'win-code')
	assert.equal(portalHypr?.matchKind, 'portal')

	// In Hyprland shell on an empty workspace 3, portal fallback does NOT silently attach to a hidden workspace
	const portalHiddenWs = matchRailSecondaryParent(
		{address: '0x55a1000000c3', workspace: '11', class: 'xdg-desktop-portal-gtk', title: 'Save File', onRail: true, pid: 7777},
		BASE_WINS,
		{hyprShell: true, activeWorkspace: 3},
	)
	assert.equal(portalHiddenWs, null)

	assert.equal(isPortalDialogClass('xdg-desktop-portal-gtk'), true)
	assert.equal(isPortalDialogClass('org.freedesktop.impl.portal.desktop.gtk'), true)
	assert.equal(isPortalDialogClass('chromium'), false)

	// Launch-claimed, duplicate, non-RAIL, and empty-RAIL cases are skipped
	assert.equal(
		matchRailSecondaryParent(
			{address: '0x55a1000000dd', workspace: '11', class: 'chromium', onRail: true, claimedByLaunch: true},
			BASE_WINS,
			{cachedRailWs: 11},
		),
		null,
	)
	assert.equal(
		matchRailSecondaryParent(
			{address: '0x55A100000020', workspace: '11', class: 'chromium', onRail: true},
			BASE_WINS,
			{cachedRailWs: 11},
		),
		null,
	)
	assert.equal(
		matchRailSecondaryParent(
			{address: '0x55a1000000ee', workspace: '1', class: 'chromium', onRail: false},
			BASE_WINS,
			{cachedRailWs: 11},
		),
		null,
	)
	assert.equal(
		matchRailSecondaryParent(
			{address: '0x55a1000000ff', workspace: '11', class: 'chromium', onRail: true},
			[],
			{cachedRailWs: 11},
		),
		null,
	)
})

test('computeRailSecondaryPlacement sizes & centers modals naturally, floats them in tiling mode, and keeps unrelated apps non-modal', () => {
	const parentRect = {x: 200, y: 100, w: 1080, h: 720}

	// Compact confirm modal preserves natural size, centers over parent, and floats in Hyprland tiling shell
	const confirm = computeRailSecondaryPlacement(
		{address: '0x55a100000101', class: 'Code', size: [440, 220], initiallyFloating: true},
		parentRect,
		WORK_AREA,
		{shell: 'hyprland', matchKind: 'pid'},
	)
	assert.equal(confirm.isDialog, true)
	assert.equal(confirm.float, true)
	assert.deepEqual(confirm.nativeSize, [440, 220])
	assert.equal(confirm.rect.w, 440)
	assert.equal(confirm.rect.h, 220)
	assert.equal(confirm.rect.x, 520)
	assert.equal(confirm.rect.y, 350)

	// File chooser portal in GNOME shell centers over parent without forcing float flag
	const picker = computeRailSecondaryPlacement(
		{address: '0x55a100000102', class: 'xdg-desktop-portal-gtk', size: [860, 580], initiallyFloating: true},
		parentRect,
		WORK_AREA,
		{shell: 'gnome', matchKind: 'portal'},
	)
	assert.equal(picker.isDialog, true)
	assert.equal(picker.float, false)
	assert.equal(picker.rect.w, 860)
	assert.equal(picker.rect.h, 580)

	// Second full-sized main app window (not natively floating) stays non-dialog so tiling mode can tile it
	const secondMain = computeRailSecondaryPlacement(
		{address: '0x55a100000103', class: 'chromium', size: [1120, 740], initiallyFloating: false},
		parentRect,
		WORK_AREA,
		{shell: 'hyprland', matchKind: 'class'},
	)
	assert.equal(secondMain.isDialog, false)
	assert.equal(secondMain.float, false)
	assert.equal(secondMain.rect.w, 1120)
	assert.equal(secondMain.rect.h, 740)

	// Small unrelated app opened via link (rail-active, not natively floating) is NOT misclassified as a modal dialog
	const unrelatedSmall = computeRailSecondaryPlacement(
		{address: '0x55a100000105', class: 'firefox', size: [720, 500], initiallyFloating: false},
		parentRect,
		WORK_AREA,
		{shell: 'hyprland', matchKind: 'rail-active'},
	)
	assert.equal(unrelatedSmall.isDialog, false)
	assert.equal(unrelatedSmall.float, false)

	// Off-edge parent or tight viewport still clamps the modal strictly inside workArea
	const tight = computeRailSecondaryPlacement(
		{address: '0x55a100000104', class: 'zenity', size: [900, 700], initiallyFloating: true},
		{x: 10, y: 10, w: 300, h: 200},
		{x: 0, y: 34, w: 500, h: 400},
		{shell: 'hyprland', matchKind: 'portal'},
	)
	assert.ok(tight.rect.x >= 0 && tight.rect.x + tight.rect.w <= 500)
	assert.ok(tight.rect.y >= 34 && tight.rect.y + tight.rect.h <= 434)
})

test('collectRailDialogDescendants keeps transient dialogs above their parent without affecting non-dialog second windows', () => {
	const wins = [
		{id: 'parent', kind: 'rail', z: 10, min: false, x: 0, y: 0, w: 1000, h: 700, payload: {rail: {address: '0x1', title: 'App'}}},
		{id: 'dlg-a', kind: 'rail', z: 12, min: false, x: 0, y: 0, w: 400, h: 240, payload: {rail: {address: '0x2', title: 'Save', parentId: 'parent', dialog: true}}},
		{id: 'dlg-nested', kind: 'rail', z: 15, min: false, x: 0, y: 0, w: 360, h: 200, payload: {rail: {address: '0x3', title: 'Overwrite?', parentId: 'dlg-a', dialog: true}}},
		{id: 'dlg-min', kind: 'rail', z: 13, min: true, x: 0, y: 0, w: 360, h: 200, payload: {rail: {address: '0x4', title: 'Hidden', parentId: 'parent', dialog: true}}},
		{id: 'second-main', kind: 'rail', z: 14, min: false, x: 0, y: 0, w: 1000, h: 700, payload: {rail: {address: '0x5', title: 'App 2', parentId: 'parent', dialog: false}}},
	]
	assert.deepEqual(collectRailDialogDescendants(wins, 'parent'), ['dlg-a', 'dlg-nested'])
	assert.deepEqual(collectRailDialogDescendants(wins, 'parent', {includeMinimized: true}), ['dlg-a', 'dlg-min', 'dlg-nested'])
})

test('pickRailCloseFocusTarget prefers sibling dialog over parent and never steals native focus when unfocused or after compositor restart', () => {
	const parent = {id: 'p', kind: 'rail', z: 10, min: false, workspace: 1, x: 0, y: 0, w: 1000, h: 700, payload: {rail: {address: '0x1111', title: 'App'}}}
	const sib1 = {id: 's1', kind: 'rail', z: 15, min: false, workspace: 1, x: 0, y: 0, w: 400, h: 240, payload: {rail: {address: '0x2222', title: 'Dialog 1', parentId: 'p', dialog: true}}}
	const sib2 = {id: 's2', kind: 'rail', z: 18, min: false, workspace: 1, x: 0, y: 0, w: 400, h: 240, payload: {rail: {address: '0x3333', title: 'Dialog 2', parentId: 'p', dialog: true}}}

	// Closing top sibling when another sibling remains restores BOTH browser and native focus to remaining sibling
	const toSib = pickRailCloseFocusTarget(sib2, [parent, sib1, sib2], {hadBrowserFocus: true, hyprShell: true, activeWorkspace: 1})
	assert.deepEqual(toSib, {browserNextId: 's1', preferNextOverOpener: true, nativeFocusAddress: '0x2222'})

	// Closing last child restores BOTH browser and native focus to parent
	const toParent = pickRailCloseFocusTarget(sib1, [parent, sib1], {hadBrowserFocus: true, hyprShell: true, activeWorkspace: 1})
	assert.deepEqual(toParent, {browserNextId: 'p', preferNextOverOpener: true, nativeFocusAddress: '0x1111'})

	// Closing an unfocused background child must NOT steal browser or native focus
	const bgClose = pickRailCloseFocusTarget(sib1, [parent, sib1], {hadBrowserFocus: false, hyprShell: true, activeWorkspace: 1})
	assert.deepEqual(bgClose, {browserNextId: null, preferNextOverOpener: false, nativeFocusAddress: null})

	// Cleanup after compositor instance restart must NOT dispatch stale parent address into new instance
	const restartClose = pickRailCloseFocusTarget(sib1, [parent, sib1], {
		hadBrowserFocus: true,
		hyprShell: true,
		activeWorkspace: 1,
		remoteInstanceChanged: true,
	})
	assert.deepEqual(restartClose, {browserNextId: null, preferNextOverOpener: false, nativeFocusAddress: null})
})

test('Desktop.tsx wires secondary RAIL correlation, dialog stacking, focus restore, and status invalidation', () => {
	const src = readFileSync(new URL('../web/src/desktop/Desktop.tsx', import.meta.url), 'utf8')
	assert.match(src, /matchRailSecondaryParent\(/)
	assert.match(src, /computeRailSecondaryPlacement\(/)
	assert.match(src, /collectRailDialogDescendants\(/)
	assert.match(src, /pickRailCloseFocusTarget\(/)
	assert.match(src, /invalidateQueries\(\{queryKey: \['hyprland\.status'\]\}\)/)
})
