// Seconds a machine that ignores Shut down gets before it's turned off; 0 keeps waiting.
export type ShutdownTimeout = 180 | 600 | 0
export const shutdownTimeoutOf = (t: number | undefined): ShutdownTimeout => (t === 600 || t === 0 ? t : 180)
// What Shut down will do, said the same way everywhere.
export function shutdownPromise(t: number | undefined): string {
	const s = shutdownTimeoutOf(t)
	if (s === 0) return 'It’s asked to shut down, like pressing its power button. If it doesn’t respond, it keeps running until you stop it.'
	return `It’s asked to shut down, like pressing its power button. If it hasn’t after ${s === 600 ? '10' : '3'} minutes, it’s turned off and unsaved work inside it is lost.`
}
