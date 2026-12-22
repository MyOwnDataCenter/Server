import type {GpuInfo} from './api'

export function shortGpuName(name: string) {
	return name.replace(/^NVIDIA GeForce /, '').replace(/^NVIDIA /, '').replace(/^AMD Radeon /, '').replace(/^Intel\(R\) /, '').replace(/^Intel /, '')
}

export function gpuReported(gpus: readonly {used: number | null}[]): boolean {
	return gpus.some((gpu) => gpu.used != null && Number.isFinite(gpu.used))
}

export function gpuGaugeItems(gpus: GpuInfo[]) {
	const known = gpus.filter((gpu) => gpu.used != null && Number.isFinite(gpu.used))
	if (!known.length) return []
	const busiest = [...known].sort((a, b) => (b.used ?? 0) - (a.used ?? 0) || a.name.localeCompare(b.name))[0]
	const percent = known.reduce((sum, gpu) => sum + (gpu.used ?? 0), 0) / known.length
	return [{
		k: 'GPU',
		key: 'gpu',
		icon: 'gpu' as const,
		p: Math.round(percent),
		sub: shortGpuName(busiest.name) || ' ',
		ready: true,
	}]
}
