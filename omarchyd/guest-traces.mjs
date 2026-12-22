
export const GUEST_ID = /^[a-f0-9]{8}$/
const CONTAINER_NAME = /^[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/
const CONTAINER_INVENTORY = /\bcontainers?\b|\bLXC\b|\bIncus\b/i

export function nameInLine(line, name) {
	const text = String(name ?? '').trim()
	if (!text) return false
	const esc = text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
	return new RegExp(`(?:^|[^\\p{L}\\p{N}_])${esc}(?=$|[^\\p{L}\\p{N}_])`, 'u').test(String(line))
}

function isMachineRow(value) {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return false
	const id = typeof value.id === 'string' ? value.id : ''
	const name = typeof value.name === 'string' ? value.name.trim() : ''
	if (!GUEST_ID.test(id) || !name) return false
	return value.osId != null || value.vmid != null || value.memoryMb != null || value.diskSizeGb != null
}

function staleGuests(content, liveIds, gone) {
	let found = false
	for (const match of String(content).matchAll(/"guestOf"\s*:\s*"([a-f0-9]{8})"/g)) {
		if (liveIds.has(match[1])) continue
		found = true
		remember(gone, match[1], '')
	}
	return found
}

function remember(gone, id, name) {
	if (!GUEST_ID.test(id)) return
	gone.push({id, name: typeof name === 'string' ? name.trim() : ''})
}

function containerBox(liveContainers, onlyContainers, liveVmIds) {
	if (!(liveContainers instanceof Set) && !(onlyContainers instanceof Set)) return null
	return {
		live: liveContainers instanceof Set ? liveContainers : null,
		only: onlyContainers instanceof Set ? onlyContainers : null,
		vmIds: liveVmIds instanceof Set ? liveVmIds : new Set(),
		found: [],
	}
}

function containerGone(label, box, liveNames) {
	if (!box || !CONTAINER_NAME.test(label)) return false
	if (liveNames.has(label) || box.vmIds.has(label)) return false
	if (box.only) return box.only.has(label)
	if (!(box.live instanceof Set)) return false
	return !box.live.has(label)
}

function rememberContainer(box, label) {
	if (box && !box.found.includes(label)) box.found.push(label)
}

function isContainerRow(value) {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return false
	const label = typeof value.name === 'string' ? value.name : ''
	if (!CONTAINER_NAME.test(label)) return false
	return value.status != null || value.os != null || value.hostId != null
}

function staleContainerOf(content, box, liveNames) {
	let found = false
	for (const match of String(content).matchAll(/"containerOf"\s*:\s*"([a-z](?:[a-z0-9-]{0,61}[a-z0-9])?)"/g)) {
		if (!containerGone(match[1], box, liveNames)) continue
		found = true
		rememberContainer(box, match[1])
	}
	return found
}

function staleContainerList(content, box, liveNames) {
	let found = false
	for (const match of String(content).matchAll(/"name"\s*:\s*"([a-z](?:[a-z0-9-]{0,61}[a-z0-9])?)"/g)) {
		if (!containerGone(match[1], box, liveNames)) continue
		found = true
		rememberContainer(box, match[1])
	}
	return found
}

function noteTool(name, content, liveIds, gone, box, liveNames) {
	const vmOn = liveIds instanceof Set
	let parsed
	try {
		parsed = JSON.parse(content)
	} catch {
		if (name === 'containers_list' && box) staleContainerList(content, box, liveNames)
		if (name === 'swarm_list') {
			if (vmOn) staleGuests(content, liveIds, gone)
			if (box) staleContainerOf(content, box, liveNames)
		}
		return
	}
	if (name === 'containers_list' && box && Array.isArray(parsed)) {
		for (const row of parsed) {
			if (isContainerRow(row) && containerGone(row.name, box, liveNames)) rememberContainer(box, row.name)
		}
		return
	}
	if (name === 'containers_create' && box && parsed && typeof parsed === 'object' && !Array.isArray(parsed) && containerGone(parsed.name, box, liveNames)) {
		rememberContainer(box, parsed.name)
		return
	}
	if (!vmOn && name !== 'swarm_list') return
	if (name === 'machines_list' && vmOn && Array.isArray(parsed)) {
		for (const row of parsed) {
			if (isMachineRow(row) && !liveIds.has(row.id)) remember(gone, row.id, row.name)
		}
		return
	}
	if (name === 'machines_details' && vmOn && isMachineRow(parsed) && !liveIds.has(parsed.id)) {
		remember(gone, parsed.id, parsed.name)
		return
	}
	if (name === 'machines_create' && vmOn && parsed && typeof parsed === 'object' && !Array.isArray(parsed) && GUEST_ID.test(parsed.id) && !liveIds.has(parsed.id)) {
		remember(gone, parsed.id, parsed.name)
		return
	}
	if (name === 'swarm_list') {
		const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.reported) ? parsed.reported : null
		if (!list) {
			if (vmOn) staleGuests(content, liveIds, gone)
			if (box) staleContainerOf(content, box, liveNames)
			return
		}
		for (const row of list) {
			const guest = typeof row?.guestOf === 'string' ? row.guestOf : ''
			if (vmOn && GUEST_ID.test(guest) && !liveIds.has(guest)) remember(gone, guest, row?.name)
			const linked = typeof row?.containerOf === 'string' ? row.containerOf : ''
			if (containerGone(linked, box, liveNames)) rememberContainer(box, linked)
		}
		return
	}
	if (name === 'usb_list' && vmOn) {
		const devices = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.devices) ? parsed.devices : null
		if (!devices) return
		for (const row of devices) {
			const bound = row?.bound
			const id = typeof bound?.id === 'string' ? bound.id : ''
			if (bound?.kind === 'machine' && GUEST_ID.test(id) && !liveIds.has(id)) remember(gone, id, bound.name)
		}
	}
}

function namesOf(gone, liveNames) {
	const out = []
	const seen = new Set()
	for (const row of gone) {
		if (!row.name || liveNames.has(row.name) || seen.has(row.name)) continue
		seen.add(row.name)
		out.push(row.name)
	}
	return out
}

function callArgs(call) {
	let args = call?.arguments
	if (typeof args === 'string') {
		try {
			args = JSON.parse(args)
		} catch {
			args = null
		}
	}
	return args && typeof args === 'object' ? args : null
}

function callsOf(message, liveIds, gone, box, liveNames) {
	if (!Array.isArray(message?.toolCalls)) return
	for (const call of message.toolCalls) {
		const tool = String(call?.name ?? '')
		const args = callArgs(call)
		if (liveIds instanceof Set && tool.startsWith('machines_')) {
			const id = typeof args?.id === 'string' ? args.id : ''
			if (GUEST_ID.test(id) && !liveIds.has(id)) remember(gone, id, '')
		}
		if (box && tool.startsWith('containers_')) {
			const label = typeof args?.name === 'string' ? args.name : ''
			if (containerGone(label, box, liveNames)) rememberContainer(box, label)
		}
	}
}

export function scrubConversation(row, {liveIds, liveNames, liveContainers, liveVmIds, onlyContainers} = {}) {
	const vmOn = liveIds instanceof Set
	const ids = vmOn ? liveIds : null
	const live = liveNames instanceof Set ? liveNames : new Set()
	const box = containerBox(liveContainers, onlyContainers, liveVmIds)
	if (!row || typeof row !== 'object') return {changed: false, names: [], ids: [], containers: []}
	const gone = []
	const messages = Array.isArray(row.messages) ? row.messages : []
	for (const message of messages) {
		callsOf(message, ids, gone, box, live)
		if (message?.role !== 'tool' || typeof message.content !== 'string') continue
		noteTool(message.name, message.content, ids, gone, box, live)
	}
	return {changed: false, names: namesOf(gone, live), ids: [...new Set(gone.map((item) => item.id))], containers: box?.found ?? []}
}

export function clipIsGoneGuest(clip, {id = '', name = '', names = [], keepIds = null} = {}) {
	const ref = clip?.ref
	if (ref?.scope === 'machine' && typeof ref.id === 'string' && GUEST_ID.test(ref.id)) {
		if (id && ref.id === id) return true
		if (keepIds instanceof Set && !keepIds.has(ref.id)) return true
	}
	if (clip?.where !== 'machine') return false
	const text = `${clip.label ?? ''}\n${clip.preview ?? ''}`
	const labels = [name, ...(Array.isArray(names) ? names : [])].map((item) => String(item ?? '').trim()).filter(Boolean)
	return labels.some((label) => nameInLine(text, label))
}

export function clipIsGoneContainer(clip, {name = '', names = [], keepNames = null} = {}) {
	const kept = keepNames instanceof Set ? keepNames : null
	const wanted = [name, ...(Array.isArray(names) ? names : [])].map((item) => String(item ?? '').trim()).filter((item) => CONTAINER_NAME.test(item) && !(kept?.has(item)))
	const ref = clip?.ref
	const linked = ref?.scope === 'container' && typeof ref.container === 'string' ? ref.container : ''
	if (CONTAINER_NAME.test(linked)) {
		if (kept?.has(linked)) return false
		if (kept) return true
		if (wanted.includes(linked)) return true
	}
	if (clip?.where !== 'container') return false
	const text = `${clip.label ?? ''}\n${clip.preview ?? ''}`
	return wanted.some((label) => (/[0-9-]/.test(label) || CONTAINER_INVENTORY.test(text)) && nameInLine(text, label))
}
