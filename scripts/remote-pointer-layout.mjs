export function savedLayout(text) {
	const rows = []
	for (const line of String(text).split('\n')) {
		const hit = /^(\S+) connected( primary)?(?: (\d+)x(\d+)([+-]\d+)([+-]\d+))?/.exec(line)
		if (!hit) continue
		if (hit[3] == null) rows.push({name: hit[1], off: true, primary: false})
		else rows.push({name: hit[1], off: false, primary: !!hit[2], w: Number(hit[3]), h: Number(hit[4]), x: Number(hit[5]), y: Number(hit[6])})
	}
	return rows
}

export function restoreCommand(saved) {
	return saved.map((row) => {
		if (row.off) return `--output ${row.name} --off`
		const primary = row.primary ? ' --primary' : ''
		return `--output ${row.name} --mode ${row.w}x${row.h} --pos ${row.x}x${row.y}${primary}`
	}).join(' ')
}
