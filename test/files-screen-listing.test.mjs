// Pure Files screen rules for listing, search, viewer, copy, and grid keyboard movement.
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {describe, test} from 'node:test'

const {nice, readStoredFilesPath, filesPathToStore, PHONE_FILES_PATH_KEY, filesListMoreLeft, FILES_LIST_PAGE, asFileSearch, searchMatchNote, pasteTransfer, showFileTransferList} = await import('../web/src/screens/filesRules.ts')
const {nextGridCell} = await import('../web/src/screens/viewer/helpers.ts')

const filesSrc = await readFile(new URL('../web/src/screens/Files.tsx', import.meta.url), 'utf8')
const viewerSrc = await readFile(new URL('../web/src/screens/viewer/FileViewer.tsx', import.meta.url), 'utf8')
const deskSrc = await readFile(new URL('../web/src/desktop/Desktop.tsx', import.meta.url), 'utf8')

describe('files screen listing helpers', () => {
	test('nice() uses the codes the files daemon sends', () => {
		assert.equal(nice('[already-exists]'), 'Something with that name is already there')
		assert.equal(nice('[destination-already-exists]'), 'Something with that name is already there')
		assert.equal(nice('[invalid-name]'), 'That name isn’t allowed')
		assert.equal(nice('[hidden-name]'), 'Names starting with a dot are hidden')
		assert.equal(nice('[cannot-trash]'), 'That can’t be moved to Trash')
		assert.equal(nice('[not-in-trash]'), 'That isn’t in Trash')
		assert.equal(nice('[only-from-trash]'), 'Only items in Trash can be deleted')
		assert.equal(nice('[outside-home]'), 'That isn’t inside Home')
		assert.equal(nice('[not-a-directory]'), 'That isn’t a folder')
		assert.equal(nice('[is-a-directory]'), 'That’s a folder, not a file')
		assert.equal(nice('[does-not-exist]'), 'That item no longer exists')
		assert.equal(nice('[subdir-of-self]'), 'A folder can’t go inside itself')
		assert.equal(nice('[not-a-directory:notes.txt]'), 'notes.txt is a file, not a folder')
		assert.equal(nice('[permission]'), 'You don’t have permission to change that folder')
		assert.notEqual(nice('[already-exists]'), 'already exists')
	})

	test('each desktop window remembers its own folder and the phone keeps the shared key', () => {
		const store = new Map()
		const read = (key) => (store.has(key) ? store.get(key) : null)
		assert.equal(readStoredFilesPath(undefined, undefined, read), null)
		assert.equal(readStoredFilesPath(undefined, '/Home/Photos', read), '/Home/Photos')
		const phone = filesPathToStore(undefined, '/Home/Documents')
		assert.equal(phone.key, PHONE_FILES_PATH_KEY)
		store.set(phone.key, phone.value)
		assert.equal(readStoredFilesPath('win-a', undefined, read), null)
		assert.equal(readStoredFilesPath('win-b', '/Home/Photos', read), '/Home/Photos')
		store.set(filesPathToStore('win-a', '/Home/Documents').key, '/Home/Documents')
		store.set(filesPathToStore('win-b', '/Home/Photos').key, '/Home/Photos')
		assert.equal(readStoredFilesPath('win-a', undefined, read), '/Home/Documents')
		assert.equal(readStoredFilesPath('win-b', undefined, read), '/Home/Photos')
		assert.equal(readStoredFilesPath(undefined, undefined, read), '/Home/Documents')
		const cleared = filesPathToStore('win-a', null)
		assert.equal(cleared.key, `${PHONE_FILES_PATH_KEY}:win-a`)
		assert.equal(cleared.value, '')
		store.set(cleared.key, cleared.value)
		assert.equal(readStoredFilesPath('win-a', '/Home/Documents', read), null)
		assert.match(deskSrc, /<Files windowId=\{win\.id\} initialPath=\{win\.payload\?\.path\} pinned=\{win\.payload\?\.pinned === true\} \/>/)
		assert.match(filesSrc, /const storageId = windowId \?\?/)
		assert.match(filesSrc, /readStoredFilesPath\(storageId/)
		assert.equal(filesSrc.includes('sessionStorage.getItem("omarchy-server:files-path")'), false)
	})

	test('a long folder page asks for another 1000 and search says when it is cut', () => {
		assert.equal(FILES_LIST_PAGE, 1000)
		assert.equal(filesListMoreLeft(5000, 1000), 4000)
		assert.equal(filesListMoreLeft(1000, 1000), 0)
		assert.equal(asFileSearch([{path: '/Home/a'}]).truncated, false)
		const page = asFileSearch({files: [{path: '/Home/a'}], truncated: true})
		assert.equal(page.files.length, 1)
		assert.equal(page.truncated, true)
		assert.equal(searchMatchNote(10, true), 'Showing the first 10 matches')
		assert.equal(searchMatchNote(10, false), null)
		assert.match(filesSrc, /useListing\(path, "name", listLimit\)/)
		assert.match(filesSrc, /Show more \(/)
		assert.match(filesSrc, /No recent files yet/)
		assert.match(filesSrc, /queryKey: \["files\.search"\]/)
	})

	test('trashing the open file clears its preview', () => {
		assert.match(filesSrc, /setPreview\(\(current\) => \(current\?\.path === p \? null : current\)\)/)
	})

	test('copy goes through the screen helper', () => {
		assert.match(filesSrc, /\bcopyText\(/)
		assert.equal(filesSrc.includes('navigator.clipboard?.writeText(v)'), false)
	})

	test('photo wheel is not passive and zoom buttons see the current pan', () => {
		assert.match(viewerSrc, /addEventListener\("wheel", onWheel, \{ passive: false \}\)/)
		assert.match(viewerSrc, /\}, \[z\.s, z\.x, z\.y, clip, region, regionReady\]\)/)
		assert.equal(viewerSrc.includes('onWheel={(e) =>'), false)
	})

	test('grid cells move left on Shift+Tab and wrap at the end of a row', () => {
		assert.deepEqual(nextGridCell(0, 2, 3, 2, 'Tab', true), [0, 1])
		assert.deepEqual(nextGridCell(1, 0, 3, 2, 'Tab', true), [0, 2])
		assert.deepEqual(nextGridCell(0, 2, 3, 2, 'Tab', false), [1, 0])
		assert.deepEqual(nextGridCell(1, 2, 3, 2, 'Tab', false), [1, 2])
		assert.deepEqual(nextGridCell(0, 1, 3, 2, 'Enter', false), [1, 1])
		assert.equal(nextGridCell(0, 0, 3, 2, 'F2', false), null)
		assert.match(viewerSrc, /tabIndex=\{editable \? 0 : undefined\}/)
		assert.match(viewerSrc, /e\.key === "Enter" \|\| e\.key === "F2"/)
		assert.match(viewerSrc, /nextGridCell/)
	})
})

describe('pasting a file or folder', () => {
	test('starts a transfer into the open folder and does not copy inside the request', () => {
		assert.deepEqual(
			pasteTransfer({id: 'abcd', name: 'Photos'}, {kind: 'server', folder: '/Home/Documents'}, {computer: null, folder: null, label: 'Host server'}),
			{name: 'Documents', dest: {folder: '/Home/Documents'}, clips: [{id: 'abcd', name: 'Photos'}]},
		)
		assert.deepEqual(
			pasteTransfer({id: 'abcd', name: 'Photos'}, {kind: 'here'}, {computer: {id: 'box1', rel: 'inbox'}, folder: '::computer/box1/inbox', label: 'Laptop'}),
			{name: 'inbox', dest: {computer: 'box1', folder: 'inbox'}, clips: [{id: 'abcd', name: 'Photos'}]},
		)
		assert.equal(pasteTransfer({id: 'abcd', name: 'Photos'}, {kind: 'here'}, {computer: null, folder: null, label: 'Host server'}), null)
		assert.match(filesSrc, /transfers\.start/)
		assert.equal(filesSrc.includes('clips.paste'), false)
		assert.match(filesSrc, /kinds=\{\["file", "upload", "clip", "backup"\]\}/)
	})
})

describe('where the file transfer list is shown', () => {
	test('the global file manager shows transfers, and a container or virtual machine page does not', () => {
		assert.equal(showFileTransferList({}), true)
		assert.equal(showFileTransferList({pinned: false}), true)
		assert.equal(showFileTransferList({pinned: true}), false)
		assert.equal(showFileTransferList({scope: {kind: 'computer', id: 'vm1', name: 'Alpine'}}), false)
		assert.equal(showFileTransferList({scope: {kind: 'container', name: 'web', hostId: 'server'}}), false)
		assert.equal(showFileTransferList({scope: {kind: 'server'}}), false)
		assert.match(filesSrc, /showFileTransferList\(\{pinned, scope\}\)/)
	})
})

describe('a pinned folder window', () => {
	test('uses the whole window, and the list follows the window width', async () => {
		const css = await readFile(new URL('../web/src/styles.css', import.meta.url), 'utf8')
		assert.match(filesSrc, /className=\{`nu-body\$\{pinned \|\| scope \? " nu-solo" : ""\}`\}/)
		assert.match(css, /\.win-body \.nu-body\.nu-solo \{\s*grid-template-columns: minmax\(0, 1fr\);/)
		assert.match(css, /\.win-body \.nu-body \{\s*grid-template-columns: 148px minmax\(0, 1fr\);/)
	})
})
