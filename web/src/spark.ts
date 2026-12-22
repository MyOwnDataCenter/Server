export const SPARK_WIDTH = 300
export const SPARK_HEIGHT = 54

export function sparkIndex(x: number, count: number, width = SPARK_WIDTH): number {
	if (count < 2) return 0
	const step = width / (count - 1)
	const index = Math.round(x / step)
	if (index < 0) return 0
	if (index > count - 1) return count - 1
	return index
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

export function readingWhen(t: number, now = Date.now()): string {
	const d = new Date(t)
	const n = new Date(now)
	const hours = d.getHours()
	const h12 = hours % 12 || 12
	const minutes = String(d.getMinutes()).padStart(2, '0')
	const time = `${h12}:${minutes} ${hours < 12 ? 'AM' : 'PM'}`
	if (d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate()) return time
	return `${MONTHS[d.getMonth()]} ${d.getDate()} ${time}`
}

export function sparkPoint(index: number, value: number, count: number, max: number, width = SPARK_WIDTH, height = SPARK_HEIGHT): {x: number; y: number} {
	const step = width / Math.max(count - 1, 1)
	const y = height - 3 - (Math.min(value, max) / max) * (height - 8)
	return {x: index * step, y}
}

export function sparkPath(
	series: number[],
	{width = SPARK_WIDTH, height = SPARK_HEIGHT, max = 100}: {width?: number; height?: number; max?: number} = {},
): string {
	if (series.length < 2) return ''
	const step = width / Math.max(series.length - 1, 1)
	const y = (v: number) => height - 3 - (Math.min(v, max) / max) * (height - 8)
	const pts = series.map((v, i) => [i * step, y(v)] as const)
	let d = `M${pts[0][0]},${pts[0][1]}`
	for (let i = 1; i < pts.length; i++) {
		const [x0, y0] = pts[i - 1]
		const [x1, y1] = pts[i]
		const cx = (x0 + x1) / 2
		d += ` C${cx},${y0} ${cx},${y1} ${x1},${y1}`
	}
	return d
}
