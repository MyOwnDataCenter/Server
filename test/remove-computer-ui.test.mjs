// Remove sheet for a joined computer: also-remove is on by default, including-protected
// starts off, and unknown container Protection asks for that second checkbox.
import assert from 'node:assert/strict'
import {mkdtemp, rm} from 'node:fs/promises'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {test} from 'node:test'

import {build} from 'esbuild'
import React from 'react'
import {createRoot} from 'react-dom/client'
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

const dir = await mkdtemp(join(new URL('.', import.meta.url).pathname, '.remove-computer-ui-'))
const outfile = join(dir, 'Swarm.mjs')
await build({
	entryPoints: [new URL('../web/src/swarm/Swarm.tsx', import.meta.url).pathname],
	bundle: true,
	format: 'esm',
	outfile,
	jsx: 'automatic',
	platform: 'browser',
	external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client', 'react-dom/server', '@tanstack/react-query'],
	logLevel: 'silent',
	loader: {'.css': 'empty', '.svg': 'empty', '.png': 'empty'},
})
const swarmUi = await import(pathToFileURL(outfile).href)
await rm(dir, {recursive: true, force: true})

const {RemoveComputer, RemoveComputerChoices} = swarmUi

const agent = {
	id: 'aabbccddeeff',
	name: 'jules',
	online: true,
	lastSeen: 1,
	enrolledAt: 1,
	allowed: {terminal: true, desktop: true, manage: true, storage: true, backup: true, services: true, files: true, vms: true, containers: true},
	on: {terminal: true, desktop: true, manage: true, storage: true, backup: true, services: true, files: true, vms: true, containers: true},
	info: {os: 'Linux', osId: 'ubuntu'},
	metrics: {cpu: null},
}

const protectedPreview = {
	vms: [{id: 'vm-keep', name: 'Kept box', protected: true}],
	containers: [{name: 'web', protected: false}],
	containersKnown: true,
}

const unknownPreview = {
	vms: [{id: 'vm-open', name: 'Open box', protected: false}],
	containers: null,
	containersKnown: false,
}

function renderRemove(preview, props = {}) {
	const qc = new QueryClient({defaultOptions: {queries: {retry: false, staleTime: Infinity}}})
	qc.setQueryData(['swarm.removePreview', agent.id], preview)
	return renderToStaticMarkup(
		React.createElement(
			QueryClientProvider,
			{client: qc},
			React.createElement(RemoveComputer, {a: agent, onClose() {}, embedded: true, ...props}),
		),
	)
}

function checkboxFor(html, label) {
	const at = html.indexOf(`>${label}<`)
	assert.notEqual(at, -1, `missing checkbox label ${label}`)
	const inputs = [...html.slice(Math.max(0, at - 280), at).matchAll(/<input\b[^>]*>/g)]
	assert.ok(inputs.length, `no checkbox before ${label}`)
	return inputs.at(-1)[0]
}

function isChecked(input) {
	return /(?:^|\s)checked(?:=""|(?=\s|>|\/))/.test(input)
}

test('the remove sheet starts with also-remove on and including-protected off', () => {
	const html = renderRemove(protectedPreview)
	assert.match(html, /also remove virtual machines and containers/)
	assert.equal(isChecked(checkboxFor(html, 'also remove virtual machines and containers')), true)
	assert.match(html, /This computer has protected virtual machines or containers/)
	assert.match(html, /including protected/)
	assert.equal(isChecked(checkboxFor(html, 'including protected')), false)
	assert.match(html, /cut off from this server/)
	assert.match(html, />\s*Remove\s*</)
})

test('also-remove off hides the protected notice and including protected', () => {
	assert.equal(typeof RemoveComputerChoices, 'function')
	const html = renderToStaticMarkup(
		React.createElement(RemoveComputerChoices, {
			preview: protectedPreview,
			removeGuests: false,
			includeProtected: false,
			onRemoveGuests() {},
			onIncludeProtected() {},
		}),
	)
	assert.match(html, /also remove virtual machines and containers/)
	assert.equal(isChecked(checkboxFor(html, 'also remove virtual machines and containers')), false)
	assert.doesNotMatch(html, /This computer has protected virtual machines or containers/)
	assert.doesNotMatch(html, /including protected/)
	assert.doesNotMatch(html, /Protection could not be checked/)
})

test('unknown container Protection asks for including protected before containers are forgotten', () => {
	const html = renderRemove(unknownPreview)
	assert.match(html, /also remove virtual machines and containers/)
	assert.equal(isChecked(checkboxFor(html, 'also remove virtual machines and containers')), true)
	assert.match(html, /Protection could not be checked/)
	assert.match(html, /including protected/)
	assert.equal(isChecked(checkboxFor(html, 'including protected')), false)
	assert.match(html, /including protected must be on before .*containers are forgotten/)
})

function installInteractiveDom() {
	class MiniNode {
		constructor(nodeType, nodeName) {
			this.nodeType = nodeType
			this.nodeName = nodeName
			this.childNodes = []
			this.parentNode = null
			this.ownerDocument = null
		}
		get firstChild() { return this.childNodes[0] ?? null }
		get lastChild() { return this.childNodes.at(-1) ?? null }
		get nextSibling() {
			if (!this.parentNode) return null
			const i = this.parentNode.childNodes.indexOf(this)
			return this.parentNode.childNodes[i + 1] ?? null
		}
		get previousSibling() {
			if (!this.parentNode) return null
			const i = this.parentNode.childNodes.indexOf(this)
			return this.parentNode.childNodes[i - 1] ?? null
		}
		appendChild(child) {
			if (child.parentNode) child.parentNode.removeChild(child)
			child.parentNode = this
			this.childNodes.push(child)
			return child
		}
		removeChild(child) {
			const i = this.childNodes.indexOf(child)
			if (i >= 0) this.childNodes.splice(i, 1)
			child.parentNode = null
			return child
		}
		insertBefore(child, ref) {
			if (child.parentNode) child.parentNode.removeChild(child)
			child.parentNode = this
			const i = ref ? this.childNodes.indexOf(ref) : -1
			if (i < 0) this.childNodes.push(child)
			else this.childNodes.splice(i, 0, child)
			return child
		}
		contains(node) {
			if (node === this) return true
			return this.childNodes.some((child) => child.contains?.(node))
		}
	}
	class MiniText extends MiniNode {
		constructor(text) {
			super(3, '#text')
			this.nodeValue = String(text)
			this.data = this.nodeValue
		}
		get textContent() { return this.nodeValue }
		set textContent(value) {
			this.nodeValue = String(value)
			this.data = this.nodeValue
		}
	}
	class MiniElement extends MiniNode {
		constructor(tag) {
			super(1, String(tag).toUpperCase())
			this.tagName = this.nodeName
			this.attributes = new Map()
			this.style = {}
			this.listeners = new Map()
			this.checked = false
			this.disabled = false
			this.value = ''
			this.type = ''
			this.className = ''
		}
		get children() { return this.childNodes.filter((node) => node.nodeType === 1) }
		get textContent() { return this.childNodes.map((node) => node.textContent).join('') }
		set textContent(value) {
			this.childNodes = []
			if (value) this.appendChild(new MiniText(value))
		}
		setAttribute(name, value) {
			this.attributes.set(name, String(value))
			if (name === 'checked') this.checked = true
			if (name === 'type') this.type = String(value)
			if (name === 'class') this.className = String(value)
		}
		getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null }
		removeAttribute(name) {
			this.attributes.delete(name)
			if (name === 'checked') this.checked = false
		}
		hasAttribute(name) { return this.attributes.has(name) }
		addEventListener(type, fn, opts) {
			if (!this.listeners.has(type)) this.listeners.set(type, [])
			this.listeners.get(type).push({fn, capture: opts === true || opts?.capture === true})
		}
		removeEventListener(type, fn) {
			const list = this.listeners.get(type) ?? []
			this.listeners.set(type, list.filter((row) => row.fn !== fn))
		}
		dispatchEvent(event) {
			Object.defineProperty(event, 'target', {configurable: true, value: event.target ?? this})
			const path = []
			let node = this
			while (node) {
				path.push(node)
				node = node.parentNode
			}
			for (const current of path.slice().reverse()) {
				Object.defineProperty(event, 'currentTarget', {configurable: true, value: current})
				for (const row of current.listeners?.get(event.type) ?? []) {
					if (row.capture) row.fn.call(current, event)
				}
			}
			for (const current of path) {
				Object.defineProperty(event, 'currentTarget', {configurable: true, value: current})
				for (const row of current.listeners?.get(event.type) ?? []) {
					if (!row.capture) row.fn.call(current, event)
				}
				if (event.cancelBubble) break
			}
			return !event.defaultPrevented
		}
		click() {
			if (this.tagName === 'INPUT' && (this.type === 'checkbox' || this.getAttribute('type') === 'checkbox')) {
				const next = !this.checked
				if (this._valueTracker) this._valueTracker.setValue(this.checked ? 'true' : 'false')
				this.checked = next
			}
			for (const type of this.tagName === 'INPUT' ? ['click', 'input', 'change'] : ['click']) {
				const event = new Event(type, {bubbles: true, cancelable: true})
				Object.defineProperty(event, 'target', {configurable: true, value: this})
				this.dispatchEvent(event)
			}
		}
		matches(sel) {
			if (sel === 'input') return this.tagName === 'INPUT'
			if (sel === 'button') return this.tagName === 'BUTTON'
			if (sel === 'label') return this.tagName === 'LABEL'
			return false
		}
		querySelectorAll(sel) {
			const out = []
			const walk = (node) => {
				if (node.nodeType === 1) {
					if (node.matches(sel)) out.push(node)
					node.childNodes.forEach(walk)
				}
			}
			this.childNodes.forEach(walk)
			return out
		}
		querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null }
		focus() {}
		blur() {}
		closest() { return null }
	}

	const documentElement = new MiniElement('html')
	const body = new MiniElement('body')
	const head = new MiniElement('head')
	documentElement.appendChild(head)
	documentElement.appendChild(body)
	const document = {
		nodeType: 9,
		documentElement,
		body,
		head,
		activeElement: body,
		createElement(tag) {
			const el = new MiniElement(tag)
			el.ownerDocument = document
			return el
		},
		createElementNS(_ns, tag) { return this.createElement(tag) },
		createTextNode(text) {
			const node = new MiniText(text)
			node.ownerDocument = document
			return node
		},
		createComment(text) {
			const node = new MiniText(text)
			node.nodeType = 8
			node.nodeName = '#comment'
			node.ownerDocument = document
			return node
		},
		getElementById() { return null },
		querySelector(sel) { return body.querySelector(sel) },
		querySelectorAll(sel) { return body.querySelectorAll(sel) },
		addEventListener() {},
		removeEventListener() {},
		visibilityState: 'visible',
	}
	documentElement.ownerDocument = document
	body.ownerDocument = document
	head.ownerDocument = document
	documentElement.dataset = {}
	documentElement.classList = {add() {}, remove() {}, contains() { return false }, toggle() {}}

	setGlobal('HTMLElement', MiniElement)
	setGlobal('Element', MiniElement)
	setGlobal('HTMLIFrameElement', class HTMLIFrameElement {})
	setGlobal('Node', MiniNode)
	setGlobal('Event', Event)
	setGlobal('document', document)
	setGlobal('window', globalThis)
	setGlobal('navigator', {onLine: true, vibrate() {}})
	setGlobal('location', {hostname: 'localhost', pathname: '/', href: 'http://localhost/'})
	setGlobal('getComputedStyle', () => ({getPropertyValue() { return '' }}))
	setGlobal('MutationObserver', class { observe() {} disconnect() {} })
	setGlobal('requestAnimationFrame', (fn) => setTimeout(fn, 0))
	setGlobal('cancelAnimationFrame', (id) => clearTimeout(id))
	return document
}

function sheetCheckbox(sheet, label) {
	const found = sheet.querySelectorAll('label').find((row) => row.textContent.includes(label))
	assert.ok(found, `missing checkbox label ${label}`)
	const input = found.querySelector('input')
	assert.ok(input, `no checkbox for ${label}`)
	return input
}

function sheetRemove(sheet) {
	const button = sheet.querySelectorAll('button').find((row) => row.textContent.includes('Remove'))
	assert.ok(button, 'missing Remove button')
	return button
}

async function waitFor(fn, ms = 2000) {
	const end = Date.now() + ms
	for (;;) {
		const value = await fn()
		if (value) return value
		if (Date.now() > end) throw new Error('timed out')
		await new Promise((resolve) => setTimeout(resolve, 20))
	}
}

test('two For-Each sheets keep including-protected independent when Remove is sent', async () => {
	const doc = installInteractiveDom()
	const first = {...agent, id: 'aabbccddeeff', name: 'jules'}
	const second = {...agent, id: '112233445566', name: 'alpine-box'}
	const sent = []
	const previousFetch = globalThis.fetch
	globalThis.fetch = async (input, init = {}) => {
		const url = String(input)
		if (url.includes('/api/rpc/swarm.remove') && !url.includes('removePreview')) {
			sent.push(JSON.parse(String(init.body ?? '{}')).input)
			return {ok: true, status: 200, json: async () => ({data: true})}
		}
		if (url.includes('/api/rpc/swarm.serverInfo')) {
			return {ok: true, status: 200, json: async () => ({data: {ca: 'ca', source: 'src', port: 1, addresses: []}})}
		}
		if (url.includes('/api/rpc/swarm.removePreview')) {
			return {ok: true, status: 200, json: async () => ({data: protectedPreview})}
		}
		return {ok: true, status: 200, json: async () => ({data: null})}
	}
	const qc = new QueryClient({defaultOptions: {queries: {retry: false, staleTime: Infinity}, mutations: {retry: false}}})
	qc.setQueryData(['swarm.removePreview', first.id], protectedPreview)
	qc.setQueryData(['swarm.removePreview', second.id], protectedPreview)
	qc.setQueryData(['swarm.serverInfo'], {ca: 'ca', source: 'src', port: 1, addresses: []})
	const host = doc.createElement('div')
	doc.body.appendChild(host)
	const root = createRoot(host)
	try {
		root.render(
			React.createElement(
				QueryClientProvider,
				{client: qc},
				React.createElement(
					'div',
					null,
					React.createElement('div', {'data-sheet': first.id}, React.createElement(RemoveComputer, {a: first, onClose() {}, embedded: true})),
					React.createElement('div', {'data-sheet': second.id}, React.createElement(RemoveComputer, {a: second, onClose() {}, embedded: true})),
				),
			),
		)
		await waitFor(() => host.querySelectorAll('label').filter((row) => row.textContent.includes('including protected')).length === 2)
		const sheets = host.children[0].children
		assert.equal(sheets.length, 2)
		assert.equal(sheetCheckbox(sheets[0], 'including protected').checked, false)
		assert.equal(sheetCheckbox(sheets[1], 'including protected').checked, false)
		sheetCheckbox(sheets[0], 'including protected').click()
		await waitFor(() => sheetCheckbox(sheets[0], 'including protected').checked === true)
		assert.equal(sheetCheckbox(sheets[1], 'including protected').checked, false)
		sheetRemove(sheets[0]).click()
		sheetRemove(sheets[1]).click()
		await waitFor(() => sent.length === 2)
		const firstSent = sent.find((row) => row.id === first.id)
		const secondSent = sent.find((row) => row.id === second.id)
		assert.equal(firstSent.removeGuests, true)
		assert.equal(firstSent.includeProtected, true)
		assert.equal(secondSent.removeGuests, true)
		assert.equal(secondSent.includeProtected, false)
	} finally {
		root.unmount()
		globalThis.fetch = previousFetch
	}
})
