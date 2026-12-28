const V2 = ['cx16', 'lahf_lm', 'popcnt', 'pni', 'ssse3', 'sse4_1', 'sse4_2']
const V3 = [...V2, 'avx', 'avx2', 'bmi1', 'bmi2', 'f16c', 'fma', 'movbe', 'xsave']
const CPU_BLOCK = 'That computer’s processor can’t run this container.'

function majorRelease(release) {
	const match = /(\d+)/.exec(String(release ?? ''))
	return match ? Number(match[1]) : null
}

export function guestCpuLevel(os, release) {
	const id = String(os ?? '').toLowerCase()
	const rel = String(release ?? '').toLowerCase()
	const major = majorRelease(rel)
	if (id === 'opensuse') {
		if (rel === 'tumbleweed' || (major != null && major >= 16)) return 'v2'
		return null
	}
	if (id === 'rockylinux' || id === 'almalinux' || id === 'centos') {
		if (major != null && major >= 10) return 'v3'
		if (major != null && major >= 9) return 'v2'
	}
	return null
}

export function parseCpuFlags(text) {
	for (const line of String(text ?? '').split('\n')) {
		if (!/^(flags|features)\s*:/i.test(line)) continue
		return line.split(':').slice(1).join(':').trim().toLowerCase().split(/\s+/).filter(Boolean)
	}
	return []
}

function hasLevel(flags, level) {
	const have = new Set((flags ?? []).map((flag) => String(flag).toLowerCase()))
	const need = level === 'v3' ? V3 : V2
	return need.every((flag) => have.has(flag))
}

function x86Arch(arch) {
	const id = String(arch ?? '').toLowerCase()
	if (!id) return true
	return id === 'x86_64' || id === 'amd64' || id === 'x64' || id === 'i386' || id === 'i686'
}

export function containerCpuFit({os, release, flags, arch} = {}) {
	const level = guestCpuLevel(os, release)
	if (!level) return {ok: true}
	if (!x86Arch(arch)) return {ok: true}
	if (!Array.isArray(flags) || !flags.length || !hasLevel(flags, level)) return {ok: false, reason: CPU_BLOCK}
	return {ok: true}
}
