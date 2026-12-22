import {lentAttachments} from './lentStorage.mjs'

export function folderStayWarning(outside, lent) {
	const covered = new Set((Array.isArray(lent) ? lent : []).map((item) => item?.path).filter(Boolean))
	const left = []
	const seen = new Set()
	for (const raw of Array.isArray(outside) ? outside : []) {
		const path = String(raw ?? '').replace(/\/+$/, '')
		if (!path || covered.has(path) || seen.has(path)) continue
		seen.add(path)
		left.push(path)
	}
	if (!left.length) return ''
	return `These folders stay on the old computer: ${left.slice(0, 3).join(', ')}`
}

export function previewStorage(input = {}) {
	const home = typeof input.home === 'string' ? input.home.replace(/\/+$/, '') : ''
	const expand = typeof input.expand === 'function' ? input.expand : (src) => src
	const binds = (Array.isArray(input.binds) ? input.binds : []).map((src) => {
		const text = String(expand(src) ?? '')
		if (home && (text === '~' || text.startsWith('~/'))) return `${home}${text.slice(1)}`
		return text
	})
	const lent = lentAttachments({
		kind: input.kind,
		appDir: input.appDir,
		home,
		binds,
		folders: input.folders,
		usb: input.usb,
		guestDir: input.guestDir,
		disks: input.disks,
		filesystems: input.filesystems,
		devices: input.devices,
		usbDevices: input.usbDevices,
	})
	return {lent, warning: folderStayWarning(input.outside, lent)}
}
