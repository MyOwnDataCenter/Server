import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {test} from 'node:test'

import {OPEN_SETTINGS, SOFTWARE_UPDATE_FOCUS_KEY, openSoftwareUpdate, takeSoftwareUpdateFocus} from '../web/src/desktop/settingsPage.ts'

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8')

function memoryStorage() {
	const map = new Map()
	return {
		getItem: (key) => (map.has(key) ? map.get(key) : null),
		setItem: (key, value) => void map.set(key, String(value)),
		removeItem: (key) => void map.delete(key),
		get: (key) => (map.has(key) ? map.get(key) : null),
		remove: (key) => void map.delete(key),
	}
}

test('opening the update note stores a one-shot focus and opens the main Settings page', () => {
	const store = memoryStorage()
	const events = []
	const prevSession = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage')
	const prevWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
	Object.defineProperty(globalThis, 'sessionStorage', {value: store, configurable: true})
	Object.defineProperty(globalThis, 'window', {
		value: {dispatchEvent: (event) => events.push(event)},
		configurable: true,
	})
	try {
		openSoftwareUpdate()
		assert.equal(store.getItem(SOFTWARE_UPDATE_FOCUS_KEY), '1')
		assert.equal(events.length, 1)
		assert.equal(events[0].type, OPEN_SETTINGS)
		assert.equal(events[0].detail, 'main')
		assert.equal(takeSoftwareUpdateFocus(store), true)
		assert.equal(store.getItem(SOFTWARE_UPDATE_FOCUS_KEY), null)
		assert.equal(takeSoftwareUpdateFocus(store), false)
	} finally {
		if (prevSession) Object.defineProperty(globalThis, 'sessionStorage', prevSession)
		else delete globalThis.sessionStorage
		if (prevWindow) Object.defineProperty(globalThis, 'window', prevWindow)
		else delete globalThis.window
	}
})

test('the phone bell and the desktop note scroll to and mark Check or Update', () => {
	const app = read('../web/src/App.tsx')
	const desk = read('../web/src/desktop/Desktop.tsx')
	const settings = read('../web/src/screens/Settings.tsx')
	const css = read('../web/src/styles.css')
	const phoneOpen = app.slice(app.indexOf('onOpen={(n) => {'), app.indexOf('onOpen={(n) => {') + 220)
	assert.match(phoneOpen, /if \(n === 'update-available'\) openSoftwareUpdate\(\)/)
	assert.equal(phoneOpen.includes("go('settings')"), false)
	assert.match(desk, /className="pop-note-go" onClick=\{\(\) => \(p\.setMenu\(null\), openSoftwareUpdate\(\)\)\}/)
	assert.match(desk, /onSettings=\{\(\) => open\('settings'\)\}/)
	assert.match(settings, /id="software-update"/)
	assert.match(settings, /settings-update-focus/)
	assert.match(settings, /className="btn small settings-update-action"/)
	assert.match(settings, /className="btn primary small settings-update-action"/)
	assert.match(settings, /className="btn get settings-update-action"/)
	assert.match(settings, /queueMicrotask\(\(\) => \{/)
	assert.match(settings, /scrollIntoView\(\{behavior: reduce \? 'auto' : 'smooth', block: 'center'\}\)/)
	assert.match(settings, /button\?\.focus\(\{preventScroll: true\}\)/)
	assert.match(css, /@keyframes settings-update-pulse/)
	assert.match(css, /prefers-reduced-motion: reduce/)
})
