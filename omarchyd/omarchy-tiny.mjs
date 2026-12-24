import {execFile} from 'node:child_process'
import {mkdir, rm, writeFile} from 'node:fs/promises'
import {join} from 'node:path'

const runCommand = (cmd, args, env) => new Promise((resolve) => execFile(cmd, args, {timeout: 10_000, env}, (err, out) => resolve(err ? null : String(out))))
const refuse = (message) => Object.assign(new Error(message), {code: 'PRECONDITION_FAILED'})

// Tiny is Omarchy's low-memory desktop: Hyprland without the bar, notifications, plugins or X11 apps.
// `omarchy-system-tiny on` restarts the computer itself, which would skip the warnings this server
// gives before a restart (a locked disk, not starting at boot). So the choice is saved here where
// Omarchy keeps it, Omarchy is asked whether it took, and the server's own restart does the rest.
export function createOmarchyTiny({home, findCommand, env = process.env, run = runCommand}) {
	const choice = join(env.XDG_STATE_HOME || join(home, '.local', 'state'), 'omarchy', 'tiny')
	let changing = Promise.resolve()

	async function status() {
		const command = await findCommand('omarchy-system-tiny')
		const text = command ? await run(command, ['status'], {...env, HOME: home}) : null
		const session = /^This session is (Tiny|the desktop)$/m.exec(text ?? '')?.[1]
		if (!session) return {available: false, running: false, next: false}
		return {available: true, running: session === 'Tiny', next: /^Every login is Tiny\b/m.test(text)}
	}

	const save = async (on) => {
		if (!on) return rm(choice, {force: true})
		await mkdir(join(choice, '..'), {recursive: true})
		await writeFile(choice, '')
	}

	async function change(on, beforeRestart) {
		const now = await status()
		if (!now.available) throw refuse('This server’s Omarchy doesn’t have Tiny yet. Update Omarchy first.')
		const restart = now.running !== on
		if (restart) await beforeRestart()
		if (now.next !== on) {
			await save(on)
			if ((await status()).next !== on) {
				await save(now.next)
				throw refuse(`Omarchy didn’t accept the change, so nothing was changed. In a terminal, run: omarchy system tiny ${on ? 'on' : 'off'}`)
			}
		}
		return {restart}
	}

	return {
		status,
		set(on, beforeRestart = async () => {}) {
			const turn = changing.then(() => change(on, beforeRestart))
			changing = turn.catch(() => {})
			return turn
		},
	}
}
