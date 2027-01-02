export type UpdateChannel = 'stable' | 'prerelease'

export const UPDATE_CHANNELS: {id: UpdateChannel; label: string; sub: string; done: string}[] = [
	{id: 'stable', label: 'Stable', sub: 'Tested releases', done: 'This server now gets stable updates'},
	{id: 'prerelease', label: 'Pre-release', sub: 'Early test builds', done: 'This server now gets pre-release updates'},
]

export const isUpdateChannel = (value: unknown): value is UpdateChannel => UPDATE_CHANNELS.some((c) => c.id === value)

export function channelConfirm(next: UpdateChannel): {title: string; body: string; confirm: string} {
	if (next === 'prerelease')
		return {
			title: 'Get pre-release updates?',
			body: 'Pre-release builds can have problems the stable release doesn’t. Keep a backup of anything important. Nothing installs until you choose Update.',
			confirm: 'Use pre-release',
		}
	return {
		title: 'Go back to stable updates?',
		body: 'This server keeps the version it has until a newer stable release is out. Until then, Reinstall puts the current stable release on it, which may be older.',
		confirm: 'Use stable',
	}
}
