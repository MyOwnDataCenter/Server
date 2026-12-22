import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {test} from 'node:test'

import {canMakeFolderIn, listedHomeFolder, toolbarNewFolderParent} from '../web/src/fleet/filePlaces.ts'

const home = {source: {kind: 'computer', id: 'kitchen'}, path: ''}
const box = {source: {kind: 'container', name: 'web', hostId: 'server'}, path: '/'}

test('a machine or container row that opens its home folder can make a folder there', () => {
	assert.equal(listedHomeFolder({tree: home}), home)
	assert.equal(listedHomeFolder({tree: box}), box)
	const emptyBox = {source: {kind: 'container', name: 'web', hostId: 'server'}, path: ''}
	assert.equal(listedHomeFolder({tree: emptyBox}), emptyBox)
})

test('a subfolder, this server, and a row with no files are not that home folder', () => {
	assert.equal(listedHomeFolder({tree: {source: {kind: 'computer', id: 'kitchen'}, path: 'Documents'}}), null)
	assert.equal(listedHomeFolder({tree: {source: {kind: 'container', name: 'web', hostId: 'server'}, path: '/root'}}), null)
	assert.equal(listedHomeFolder({tree: {source: {kind: 'server'}, path: '/Home'}}), null)
	assert.equal(listedHomeFolder({places: [{path: '/Home'}]}), null)
	assert.equal(listedHomeFolder({}), null)
})

test('an opened computer or container folder can make a folder there', () => {
	assert.equal(canMakeFolderIn('::computer/kitchen', {computerBrowsable: true}), true)
	assert.equal(canMakeFolderIn('::computer/kitchen/Documents', {computerBrowsable: true}), true)
	assert.equal(canMakeFolderIn('::container/server/web'), true)
	assert.equal(canMakeFolderIn('::container/server/web/var'), true)
	assert.equal(canMakeFolderIn('/Home', {writable: true}), true)
	assert.equal(canMakeFolderIn('::computer/kitchen', {computerBrowsable: false}), false)
	assert.equal(canMakeFolderIn('/Home', {writable: false}), false)
	assert.equal(canMakeFolderIn('/Trash'), false)
	assert.equal(canMakeFolderIn('::server'), false)
	assert.equal(canMakeFolderIn('::recents'), false)
	assert.equal(canMakeFolderIn(null), false)
	assert.equal(canMakeFolderIn('::computer/kitchen', {computerBrowsable: true, searching: true}), false)
	assert.equal(canMakeFolderIn('::container/server/web', {selecting: true}), false)
})

test('the toolbar New folder button stays on the pinned folder', () => {
	assert.equal(toolbarNewFolderParent('/Home/Photos', '/Home'), '/Home')
	assert.equal(toolbarNewFolderParent('::computer/kitchen/Documents', '::computer/kitchen'), '::computer/kitchen')
	assert.equal(toolbarNewFolderParent('::container/server/web/var', '::container/server/web'), '::container/server/web')
	assert.equal(toolbarNewFolderParent('/Home/Photos', null), '/Home/Photos')
})

test('the opened folder shows New folder even when the path is a computer or container', async () => {
	const src = await readFile(new URL('../web/src/screens/Files.tsx', import.meta.url), 'utf8')
	const actions = src.slice(src.indexOf('className="files-actions"'), src.indexOf('className="nu-body"'))
	assert.match(actions, /canMakeFolder/)
	assert.match(actions, /parent: makeFolderAt/)
	assert.match(actions, />\s*New folder\s*</)
	const button = actions.slice(actions.indexOf('New folder') - 400, actions.indexOf('New folder'))
	assert.equal(button.includes('!path.startsWith("::")'), false)
	const tree = await readFile(new URL('../web/src/fleet/FileTree.tsx', import.meta.url), 'utf8')
	const folder = tree.slice(tree.indexOf('export function TreeFolder'), tree.indexOf('export type PlaceRow'))
	assert.match(folder, /id: 'new-folder', label: 'New folder'/)
	assert.match(src, /id: "new-folder", label: "New folder"/)
	assert.match(src, /setPrompt\(\{kind: "folder", parent: f\.path\}\)/)
})

test('the machine row puts New folder on the line, and Open stays last', async () => {
	const src = await readFile(new URL('../web/src/fleet/FileTree.tsx', import.meta.url), 'utf8')
	const row = src.slice(src.indexOf('function RootRow'), src.indexOf('export function FileRoots'))
	assert.match(row, /listedHomeFolder\(root\)/)
	assert.match(row, /title="New folder"/)
	assert.match(row, /icon="folder-plus"/)
	assert.ok(row.indexOf('title="New folder"') < row.lastIndexOf('title="Open"'))
})
