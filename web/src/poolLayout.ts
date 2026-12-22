export const PROFILE: Record<string, string> = {
	single: 'Combined · no copies',
	raid1: 'Mirrored · every file on 2 drives',
	raid10: 'RAID 10 · mirrored and striped',
	dup: 'Single drive',
	stripe: 'Combined · no copies',
	mirror: 'Mirrored',
	raidz1: 'RAID-Z1 · survives 1 drive failing',
	raidz2: 'RAID-Z2 · survives 2 drives failing',
}

export const POOL_NOT_MOUNTED = 'Not mounted. Check its drives are connected, then restart.'

export function poolLayoutWords(profile: string | null | undefined): string {
	if (!profile) return ''
	return PROFILE[profile] ?? profile
}
