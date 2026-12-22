export type WalkKind = 'app' | 'vm' | 'container'
export type WalkChoice = 'start' | 'copy' | 'relocate'

export type WalkLent = {
	id: string
	kind: 'folder' | 'usb' | 'disk'
	label: string
	path: string
	copyable?: boolean
}

export type WalkInput = {
	kind?: WalkKind
	lent?: WalkLent[]
	choice?: WalkChoice | null
	liveOk?: boolean
	previewOk?: boolean
	storageReady?: boolean
	guestStopped?: boolean
	destinations?: Record<string, string>
}

const LABELS: Record<WalkChoice, string> = {
	start: 'Start now',
	copy: 'Copy the files',
	relocate: 'Move the disk yourself',
}

const DESCRIPTIONS: Record<WalkChoice, string> = {
	start: 'Copy it and start it on the new computer. The attached folders and devices stay where they are.',
	copy: 'Stop it, copy each attached folder into a folder you name on the new computer, then start it attached to those folders.',
	relocate: 'Stop it and copy it without those files. Mount the disk or plug in the device on the new computer, then start it attached there.',
}

function offeredChoices(lent: WalkLent[]): WalkChoice[] {
	if (!lent.length) return []
	return lent.every((item) => item?.copyable !== false) ? ['start', 'copy', 'relocate'] : ['start', 'relocate']
}

function filled(value: string | undefined) {
	return typeof value === 'string' && value.trim() !== ''
}

export function restoreGate(input: {holding?: boolean; ok?: boolean} = {}) {
	return {locked: input.holding === true && input.ok !== true}
}

export function formatMoveBytes(bytes: number | null | undefined): string {
	if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return ''
	const units = ['bytes', 'KB', 'MB', 'GB', 'TB']
	let value = bytes
	let unit = 0
	while (value >= 1024 && unit < units.length - 1) {
		value /= 1024
		unit += 1
	}
	const shown = unit === 0 ? String(Math.round(value)) : (value >= 10 ? value.toFixed(0) : value.toFixed(1))
	return `${shown} ${units[unit]}`
}

export function moveWalk(input: WalkInput = {}) {
	const lent = Array.isArray(input.lent) ? input.lent : []
	const offered = offeredChoices(lent)
	const liveOk = input.liveOk === true
	if (!offered.length) {
		return {show: false, choices: [], choice: null as WalkChoice | null, stop: false, live: liveOk, instructions: '', paths: [], proceed: false}
	}
	const choice: WalkChoice = input.choice && offered.includes(input.choice) ? input.choice : 'relocate'
	const stop = input.kind === 'app' || choice !== 'start' || !liveOk
	const live = choice === 'start' && input.kind !== 'app' && liveOk
	const instructions = choice === 'start'
		? ''
		: choice === 'copy'
			? 'Create a folder on the new computer for each of these, or mount a disk that has room. Enter the path for each one.'
			: 'Mount the disk on the new computer, or plug in the device. Enter the new path or pick the device.'
	const paths = (choice === 'start' ? [] : lent.filter((item) => choice === 'relocate' || item.kind === 'folder')).map((item) => ({
		id: item.id,
		label: item.label,
		kind: item.kind,
		prompt: item.kind === 'usb' ? 'device' as const : 'path' as const,
	}))
	const destinations = input.destinations ?? {}
	const storageOk = choice === 'start' || (input.storageReady === true && paths.every((path) => filled(destinations[path.id])))
	const guestOk = input.kind === 'app' || !stop || input.guestStopped === true
	return {
		show: true,
		choices: offered.map((id) => ({id, label: LABELS[id], description: DESCRIPTIONS[id]})),
		choice,
		stop,
		live,
		instructions,
		paths,
		proceed: input.previewOk === true && storageOk && guestOk,
	}
}
