import type {OrchTab} from './orchestratorLogic.ts'

export const OPEN_ORCHESTRATOR = 'omarchy-open-orchestrator'

let pending: OrchTab | null = null

export function openOrchestratorBackup() {
	pending = 'backup'
	window.dispatchEvent(new CustomEvent<OrchTab>(OPEN_ORCHESTRATOR, {detail: 'backup'}))
}

export function takePendingOrchestratorTab(): OrchTab | null {
	const tab = pending
	pending = null
	return tab
}
