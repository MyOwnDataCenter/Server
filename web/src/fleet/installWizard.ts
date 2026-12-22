
import type {InstallReview} from '../api.ts'
import {installNeedsReview} from '../installReview.ts'

export type InstallWizardPage = 'about' | 'destination' | 'settings' | 'install'

export function installHasSettings(review: InstallReview | null | undefined) {
	return installNeedsReview(review) || Boolean(review?.oidc?.supported)
}

export function installWizardPages(hasSettings: boolean): InstallWizardPage[] {
	return hasSettings ? ['about', 'destination', 'settings', 'install'] : ['about', 'destination', 'install']
}

export function installWizardSettle(pages: readonly InstallWizardPage[], page: InstallWizardPage): InstallWizardPage {
	if (pages.includes(page)) return page
	if (page === 'install' || page === 'settings') return pages.includes('destination') ? 'destination' : (pages[0] ?? 'about')
	return pages[0] ?? 'about'
}

export function installWizardMove(pages: readonly InstallWizardPage[], page: InstallWizardPage, dir: 1 | -1): InstallWizardPage {
	const index = pages.indexOf(page)
	if (index < 0) {
		const settled = installWizardSettle(pages, page)
		if (dir < 0) return settled
		const at = pages.indexOf(settled)
		return pages[at + 1] ?? settled
	}
	return pages[index + dir] ?? page
}

export function destinationCanContinue(chosenReady: boolean, review: 'pending' | 'success' | 'error'): boolean {
	return chosenReady && review === 'success'
}

export function installListsSettled(machinesPending: boolean, computersPending: boolean): boolean {
	return !machinesPending && !computersPending
}

export function keepSettingsStep(kept: boolean, machineChanged: boolean, reviewSucceeded: boolean, reviewHasSettings: boolean): boolean {
	if (machineChanged) return reviewSucceeded && reviewHasSettings
	if (reviewSucceeded) return reviewHasSettings
	return kept
}

export function settingsAfterMachine(kept: boolean, rememberedMachine: string, machineKey: string, reviewSucceeded: boolean, reviewHasSettings: boolean): {machine: string; kept: boolean; clearChoice: boolean} {
	if (rememberedMachine !== machineKey) return {machine: machineKey, kept: reviewSucceeded && reviewHasSettings, clearChoice: true}
	return {machine: rememberedMachine, kept: keepSettingsStep(kept, false, reviewSucceeded, reviewHasSettings), clearChoice: false}
}

export function installWizardDepth(pages: readonly InstallWizardPage[], current: InstallWizardPage, id: InstallWizardPage): 0 | 1 | 2 | null {
	const at = pages.indexOf(current)
	const index = pages.indexOf(id)
	if (at < 0 || index < 0) return null
	const depth = at - index
	if (depth < 0 || depth > 2) return null
	return depth as 0 | 1 | 2
}
