// The keyboard layout of this server's Desktop, in Settings. Owner only. One layout for the whole
// server: the Desktop's virtual keyboard types with it, and a phone keyboard presses its keys.
import {useQuery} from '@tanstack/react-query'

import {query} from './api'
import {useKeyboardLayout, useUser} from './data'
import {Fold} from './fold'
import {isOwner} from './isOwner'
import {useSave} from './screens/formSheet'
import {Group} from './ui'

type Choice = {id: string; label: string}

export function DesktopKeyboard() {
	const user = useUser()
	const owner = isOwner(user.data)
	const saved = useKeyboardLayout()
	const choices = useQuery({
		queryKey: ['system.keyboardLayouts'],
		queryFn: () => query<Choice[]>('system.keyboardLayouts'),
		enabled: owner,
		staleTime: 5 * 60_000,
	})
	const save = useSave()
	if (!owner || !saved.data) return null
	const {layout, inUse, damaged} = saved.data
	const shown = save.isPending ? String((save.variables?.input as {layout?: string} | undefined)?.layout ?? layout) : layout
	const list = choices.data ?? [{id: 'us', label: 'English (US)'}]
	// A layout saved before it was installed here still shows, so the box never lies about what was chosen.
	const options = list.some((c) => c.id === shown) ? list : [...list, {id: shown, label: shown}]
	const label = options.find((c) => c.id === shown)?.label ?? shown
	const problem = damaged
		? 'The saved layout could not be read, so the Desktop types with US.'
		: inUse !== layout
			? 'This layout could not be loaded, so the Desktop types with US. Pick it again to try once more.'
			: ''
	return (
		<Fold id="settings-keyboard" icon="keyboard" color="var(--peach)" label="Desktop keyboard" sub="The layout the Desktop types with" value={label}>
			<Group title="Desktop keyboard" footer={problem || 'Choose the layout of the keyboard you type with. It is used for everyone on this server’s Desktop, and for a phone keyboard on it.'}>
				<div style={{padding: '12px 12px 8px'}}>
					<div className="field">
						<label htmlFor="desktop-keyboard-layout">Layout</label>
						<select
							id="desktop-keyboard-layout"
							value={shown}
							disabled={save.isPending}
							onChange={(e) => save.mutate({path: 'system.setKeyboardLayout', input: {layout: e.target.value}, done: 'Desktop keyboard saved', refresh: ['system.keyboardLayout']})}
						>
							{options.map((c) => (
								<option key={c.id} value={c.id}>
									{c.label}
								</option>
							))}
						</select>
					</div>
				</div>
			</Group>
		</Fold>
	)
}
