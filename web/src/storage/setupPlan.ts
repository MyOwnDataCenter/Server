// What the "Set up drives" wizard shows and does, kept apart from the screen so it can be tested.

export type FsKind = 'btrfs' | 'zfs'
export type Layout = 'single' | 'raid1' | 'raid10' | 'stripe' | 'mirror' | 'raidz1' | 'raidz2'
export type LayoutOption = {id: Layout; fs: FsKind; label: string; min: number; usable: number; about: string}
type SetupDrive = {path: string; name: string; model: string | null; serial: string | null; size: number; role: 'system' | 'pool' | 'blank' | 'data'; mounted: boolean; mounts: string[]; removable: boolean}

// The ways a pool can keep its drives, for the drives picked, with the space each leaves to use.
export function layoutOptions(fs: FsKind, sizes: number[]): LayoutOption[] {
	const n = sizes.length
	const total = sizes.reduce((a, b) => a + b, 0)
	const smallest = n ? Math.min(...sizes) : 0
	const largest = n ? Math.max(...sizes) : 0
	const all: LayoutOption[] = [
		{id: 'single', fs: 'btrfs', label: 'Combined', min: 1, usable: total, about: n > 1 ? 'All drives’ space combined. If one drive fails, files on it are lost: keep backups.' : 'One drive. Keep backups of anything important.'},
		{id: 'raid1', fs: 'btrfs', label: 'Mirrored', min: 2, usable: Math.min(total / 2, total - largest), about: 'Every file is kept on two different drives, so the pool survives one drive failing.'},
		{id: 'raid10', fs: 'btrfs', label: 'RAID 10', min: 4, usable: total / 2, about: 'Mirrored pairs, striped for speed. Survives one drive failing.'},
		{id: 'stripe', fs: 'zfs', label: 'Combined', min: 1, usable: total, about: n > 1 ? 'All drives’ space combined. If any drive fails, the whole pool is lost: keep backups.' : 'One drive. Keep backups of anything important.'},
		{id: 'mirror', fs: 'zfs', label: 'Mirrored', min: 2, usable: smallest, about: `Every drive holds a full copy. Survives ${n > 1 ? n - 1 : 1} drive${n > 2 ? 's' : ''} failing.`},
		{id: 'raidz1', fs: 'zfs', label: 'RAID-Z1', min: 3, usable: (n - 1) * smallest, about: 'Parity across all drives. Survives one drive failing.'},
		{id: 'raidz2', fs: 'zfs', label: 'RAID-Z2', min: 4, usable: (n - 2) * smallest, about: 'Double parity. Survives two drives failing at once.'},
	]
	return all.filter((l) => l.fs === fs && n >= l.min)
}

// The layout to start on: survives a drive failing when there are drives enough.
export function defaultLayout(fs: FsKind, n: number): Layout {
	if (fs === 'zfs') return n >= 4 ? 'raidz2' : n === 3 ? 'raidz1' : n === 2 ? 'mirror' : 'stripe'
	return n >= 2 ? 'raid1' : 'single'
}

export function pickLayout(fs: FsKind, sizes: number[], wanted: Layout): LayoutOption | undefined {
	const options = layoutOptions(fs, sizes)
	return options.find((l) => l.id === wanted) ?? options.find((l) => l.id === defaultLayout(fs, sizes.length)) ?? options[0]
}

// The drives that can be set up: anything not holding the system and not already in a pool.
export function setupCandidates<D extends SetupDrive>(drives: D[]): D[] {
	return drives.filter((d) => d.role === 'blank' || d.role === 'data').sort((a, b) => a.name.localeCompare(b.name))
}

// What happens to each drive, in order, before the pool is made from them.
export type DriveStep = {path: string; unmount: boolean; wipe: boolean}
export function setupSteps(picked: SetupDrive[]): DriveStep[] {
	return picked.map((d) => ({path: d.path, unmount: d.mounted, wipe: d.role === 'data'}))
}

// The drives whose contents are erased: any that aren't blank.
export function erasedDrives<D extends SetupDrive>(picked: D[]): D[] {
	return picked.filter((d) => d.role === 'data')
}

// The words to type before drives with data are erased. Blank drives need no typing.
export function erasePhrase(count: number): string {
	return count ? `erase ${count} drive${count === 1 ? '' : 's'}` : ''
}
export function erasePhraseMatches(count: number, typed: string): boolean {
	return !count || typed.trim().toLowerCase().replace(/\s+/g, ' ') === erasePhrase(count)
}

export const POOL_NAME = /^[a-z][a-z0-9-]{0,31}$/
export function poolNameProblem(name: string, taken: string[]): string {
	if (!name) return 'Give the pool a name.'
	if (taken.includes(name)) return 'That name is taken.'
	if (!POOL_NAME.test(name)) return 'Start with a letter; use a-z, 0-9 and -.'
	return ''
}
export function suggestedName(taken: string[]): string {
	for (const base of ['storage', 'tank', 'data']) if (!taken.includes(base)) return base
	let n = 2
	while (taken.includes(`storage-${n}`)) n++
	return `storage-${n}`
}
