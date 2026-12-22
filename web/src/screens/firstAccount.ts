import type {Bootstrap} from '../api'

export const CREATE_OWNER_COMMAND = 'node ~/.local/share/omarchy-server/app/omarchyd/cli.mjs create-owner --data ~/.local/share/omarchy-server/omarchyd'

export function needsFirstAccount(boot: Pick<Bootstrap, 'server'>): boolean {
	return boot.server?.onboarded === false
}
