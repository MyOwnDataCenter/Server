export function phoneSettingsGearAction(tab: string): 'reset-main' | 'open-settings' {
	return tab === 'settings' ? 'reset-main' : 'open-settings'
}
