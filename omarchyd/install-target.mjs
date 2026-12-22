
const TARGET_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/

export function installTargetId(target) {
	if (target == null || target === '' || target === 'server') return null
	const id = String(target)
	if (!TARGET_ID.test(id) || id.includes('..')) return false
	return id
}
