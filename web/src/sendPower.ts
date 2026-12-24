export type Confirm = (o: {title: string; body: string; confirm: string; danger?: boolean; icon?: 'restart' | 'power' | 'alert'}) => Promise<boolean>
const OFF = /^BOOT_START_OFF: ?/
const LOCKED = /^DISK_LOCKED: ?/

// Asks again when the server says it wouldn't come back by itself.
export async function sendPower<T>(kind: 'restart' | 'shutdown', send: (flags?: Record<string, boolean>) => Promise<T>, confirm: Confirm, toast: (m: string, error?: boolean) => void, done: (result: T) => void) {
	const flags: Record<string, boolean> = {}
	try {
		return done(await send())
	} catch (e) {
		let message = (e as Error).message ?? ''
		if (LOCKED.test(message)) {
			const anyway = await confirm({
				title: 'It will wait for the disk password',
				body: `${message.replace(LOCKED, '')} Restart only if someone can type it, or set the disk to unlock by itself (Settings explains how).`,
				confirm: 'Restart anyway',
				danger: true,
				icon: 'alert',
			})
			if (!anyway) return
			flags.evenIfDiskLocked = true
			try {
				return done(await send(flags))
			} catch (err) {
				message = (err as Error).message ?? ''
			}
		}
		if (!OFF.test(message)) return toast(message, true)
		const anyway = await confirm({
			title: 'It won’t come back by itself',
			body: `${message.replace(OFF, '')} Until then, someone has to sign in at the server after it starts.`,
			confirm: kind === 'restart' ? 'Restart anyway' : 'Shut down anyway',
			danger: true,
			icon: 'alert',
		})
		if (!anyway) return
		try {
			done(await send({...flags, evenIfNoBootStart: true}))
		} catch (err) {
			toast((err as Error).message, true)
		}
	}
}
