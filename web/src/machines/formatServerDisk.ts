import {bytes} from '../formatBytes.ts'

export function formatServerDiskGb(gb: number): string {
	if (!Number.isFinite(gb)) return '–'
	return bytes(gb * 1024 ** 3).replace(/\.0 (?=[A-Z])/, ' ')
}
