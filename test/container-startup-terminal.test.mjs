import {readFileSync} from 'node:fs'
import {test} from 'node:test'
import assert from 'node:assert/strict'

const {showEmbeddedContainerTerminal} = await import('../web/src/containers/startupTerminal.ts')

const page = readFileSync(new URL('../web/src/containers/ContainerDetail.tsx', import.meta.url), 'utf8')

test('the in-page terminal is for startup and connector install, and comes down when the page shows the error', () => {
	assert.equal(showEmbeddedContainerTerminal({status: 'running', job: 'creating'}), true)
	assert.equal(showEmbeddedContainerTerminal({status: 'running', job: 'setting up'}), true)
	assert.equal(showEmbeddedContainerTerminal({status: 'running', job: 'installing connector'}), true)
	assert.equal(showEmbeddedContainerTerminal({status: 'creating', job: 'creating'}), false)
	assert.equal(showEmbeddedContainerTerminal({status: 'running', job: null}), false)
	assert.equal(showEmbeddedContainerTerminal({status: 'running', job: 'backing up'}), false)
	assert.equal(showEmbeddedContainerTerminal({status: 'stopped'}), false)
	assert.equal(showEmbeddedContainerTerminal({status: 'running', job: 'installing connector', error: 'Couldn’t install the connector.'}), false)
	assert.equal(showEmbeddedContainerTerminal({status: 'running', error: 'Couldn’t install the connector.'}), false)
	assert.match(page, /showEmbeddedContainerTerminal\(c\)/)
	assert.match(page, /\{showEmbeddedContainerTerminal\(c\) && \(\s*<EmbeddedConsole name=\{c\.name\} hostId=\{c\.hostId\}/)
	assert.match(page, /\{showEmbeddedContainerTerminal\(c\) \? \(\s*<EmbeddedConsole name=\{c\.name\} hostId=\{c\.hostId\}/)
	const terminalChoice = page.slice(page.indexOf('showEmbeddedContainerTerminal(c) ?'), page.indexOf('{agentTerm !== null'))
	assert.match(terminalChoice, /c\.status === 'running' && !\(agent\?\.online && agentMay\(agent, 'terminal'\)\)/)
	assert.match(terminalChoice, /className="btn primary"/)
	assert.doesNotMatch(terminalChoice, /btn small/)
})
