
function absolutePath(value) {
	if (typeof value !== 'string') return ''
	const text = value.trim()
	if (!text.startsWith('/') || text.includes('\0') || text.includes('${')) return ''
	if (text === '/') return '/'
	return text.replace(/\/+$/, '')
}

function inside(path, root) {
	const dir = absolutePath(root)
	if (!dir || !path) return false
	return path === dir || path.startsWith(`${dir}/`)
}

function folderItem(path) {
	return {id: `folder:${path}`, kind: 'folder', label: path, path, copyable: true}
}

function diskItem(path) {
	return {id: `disk:${path}`, kind: 'disk', label: path, path, copyable: false}
}

function usbItem(device) {
	if (!device || typeof device !== 'object') return null
	const id = String(device.id ?? '').trim()
	if (!id) return null
	const path = typeof device.path === 'string' ? device.path.trim() : ''
	const name = typeof device.name === 'string' ? device.name.trim() : ''
	return {id: `usb:${id}`, kind: 'usb', label: name || path || id, path, copyable: false}
}

function byPath(a, b) {
	if (a.path !== b.path) return a.path < b.path ? -1 : 1
	return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

function byId(a, b) {
	return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

function addFolder(into, path) {
	if (!path || into.has(path)) return
	into.set(path, folderItem(path))
}

function savedPaths(folders) {
	if (!folders || typeof folders !== 'object' || Array.isArray(folders)) return []
	return Object.values(folders)
}

function usbList(guest, key) {
	const seen = new Set()
	const out = []
	const lists = [guest?.[key], key === 'usb' ? guest?.usbDevices : guest?.usb]
	for (const list of lists) {
		if (!Array.isArray(list)) continue
		for (const device of list) {
			const item = usbItem(device)
			if (!item || seen.has(item.id)) continue
			seen.add(item.id)
			out.push(item)
		}
	}
	return out.sort(byId)
}

function appLent(guest) {
	const folders = new Map()
	for (const value of savedPaths(guest.folders)) {
		const path = absolutePath(value)
		if (!path || inside(path, guest.appDir)) continue
		addFolder(folders, path)
	}
	for (const bind of Array.isArray(guest.binds) ? guest.binds : []) {
		const path = absolutePath(bind)
		if (!path || inside(path, guest.appDir)) continue
		addFolder(folders, path)
	}
	return [...folders.values()].sort(byPath).concat(usbList(guest, 'usb'))
}

function vmLent(guest) {
	const folders = new Map()
	for (const share of Array.isArray(guest.filesystems) ? guest.filesystems : []) {
		const path = absolutePath(share?.source)
		if (!path || inside(path, guest.guestDir)) continue
		addFolder(folders, path)
	}
	const disks = new Map()
	for (const disk of Array.isArray(guest.disks) ? guest.disks : []) {
		if (disk?.device !== 'disk' || disk.format === 'qcow2') continue
		const path = absolutePath(disk.file)
		if (!path || inside(path, guest.guestDir) || disks.has(path)) continue
		disks.set(path, diskItem(path))
	}
	return [...folders.values()].sort(byPath).concat([...disks.values()].sort(byPath), usbList(guest, 'usbDevices'))
}

function containerLent(guest) {
	const devices = Array.isArray(guest.devices) ? guest.devices : []
	const root = devices.find((device) => device?.type === 'disk' && device?.name === 'root')
	const folders = new Map()
	for (const device of devices) {
		if (device?.type !== 'disk' || device.name === 'root') continue
		const path = absolutePath(device.source)
		if (!path || inside(path, root?.source)) continue
		addFolder(folders, path)
	}
	return [...folders.values()].sort(byPath)
}

export function lentAttachments(guest) {
	if (!guest || typeof guest !== 'object') return []
	if (guest.kind === 'app') return appLent(guest)
	if (guest.kind === 'vm') return vmLent(guest)
	if (guest.kind === 'container') return containerLent(guest)
	return []
}
