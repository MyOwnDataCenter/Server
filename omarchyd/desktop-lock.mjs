import {readdir, stat} from 'node:fs/promises'
import {join} from 'node:path'

const newest = async (dir, pattern) => {
	const found = []
	for (const name of await readdir(dir).catch(() => [])) {
		if (!pattern.test(name)) continue
		const s = await stat(join(dir, name)).catch(() => null)
		if (s) found.push({name, at: s.mtimeMs})
	}
	return found.sort((a, b) => b.at - a.at)[0]?.name ?? null
}

// Locks the desktop, however this version of Omarchy does it:
// - Tiny has no lock screen, so Omarchy's own "lock" there is signing out.
// - Omarchy 4's lock screen belongs to its shell, which doesn't listen to loginctl lock-session.
// - Before that, hypridle answered loginctl, and hyprlock was the lock screen.
export async function lockOmarchyDesktop({sh, findCommand, runtime, user, env = process.env, log = console.error}) {
	const wayland = await newest(runtime, /^wayland-\d+$/)
	const omarchyPath = env.OMARCHY_PATH || '/usr/share/omarchy'
	if (wayland) {
		const signature = await newest(join(runtime, 'hypr'), /./)
		const session = {
			...env,
			OMARCHY_PATH: omarchyPath,
			PATH: [join(omarchyPath, 'bin'), env.PATH].filter(Boolean).join(':'),
			XDG_RUNTIME_DIR: runtime,
			WAYLAND_DISPLAY: wayland,
			...(signature ? {HYPRLAND_INSTANCE_SIGNATURE: signature} : {}),
		}
		if (await stat(join(runtime, 'omarchy-tiny')).then(() => true, () => false)) {
			const system = await findCommand('omarchy-system')
			const r = system ? await sh(system, ['logout'], 35_000, session) : {ok: false, err: 'omarchy-system wasn’t found'}
			if (!r.ok) throw new Error(`Tiny couldn’t sign out: ${r.err.trim() || 'no reason given'}`)
			return 'signed-out'
		}
		const shell = await findCommand('omarchy-shell')
		if (shell) {
			const r = await sh(shell, ['lock', 'lock'], 10_000, session)
			// It prints "failed" or "missing-pam", and still exits 0, when it couldn't lock.
			if (r.ok && r.out.trim() === 'ok') return 'locked'
			log(`[omarchyd] Omarchy’s lock screen didn’t start (${(r.out + r.err).trim() || 'no answer'}); trying another way`)
			const h = await sh('systemd-run', ['--user', '--collect', `--setenv=WAYLAND_DISPLAY=${wayland}`, `--setenv=XDG_RUNTIME_DIR=${runtime}`, 'hyprlock'])
			if (h.ok) return 'locked'
		}
	}
	const list = await sh('loginctl', ['list-sessions', '--no-legend'])
	for (const line of list.out.split('\n')) {
		const [id, , name] = line.trim().split(/\s+/)
		if (!id || name !== user) continue
		const type = await sh('loginctl', ['show-session', id, '-p', 'Type', '--value'])
		if (!/wayland|x11/.test(type.out)) continue
		if ((await sh('loginctl', ['lock-session', id])).ok) return 'asked'
	}
	if (!wayland) return 'no-desktop'
	const r = await sh('systemd-run', ['--user', '--collect', `--setenv=WAYLAND_DISPLAY=${wayland}`, `--setenv=XDG_RUNTIME_DIR=${runtime}`, 'hyprlock'])
	if (!r.ok) throw new Error(r.err || 'hyprlock didn’t start')
	return 'locked'
}
