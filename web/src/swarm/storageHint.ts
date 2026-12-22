export function storageRowSub(allowed: boolean, on: boolean): string {
	if (!allowed) return 'Pair this computer again with Storage switched on.'
	if (!on) return 'Switched off here. Turn Storage on under Allowed here.'
	return 'Drives, format extra disks, and pools on this computer'
}
