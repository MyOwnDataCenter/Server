import {useQuery} from '@tanstack/react-query'

import {query} from '../api'
import {driveRoomNote, placeLabel, showDrivePicker, type DiskPlace} from './drives'

export function useDiskPlaces(enabled: boolean) {
	return useQuery({queryKey: ['machines.diskPlaces'], queryFn: () => query<DiskPlace[]>('machines.diskPlaces'), enabled, staleTime: 15_000})
}

// Which drive a new disk goes on. Nothing shows until there's a pool to choose.
export function DriveSelect({places, owner, remote, value, onChange, sizeGb, id = 'vm-drive'}: {places: DiskPlace[] | undefined; owner: boolean; remote: boolean; value: string; onChange: (id: string) => void; sizeGb: number; id?: string}) {
	if (!showDrivePicker(places, owner, remote)) {
		if (!owner || remote || places?.length !== 1) return null
		return <p className="muted drive-note">The disk goes on this server’s drive. To use another drive, make a pool from it on Storage.</p>
	}
	const chosen = places?.find((p) => p.id === value)
	const note = driveRoomNote(chosen, sizeGb)
	return (
		<div className="drive-pick">
			<label htmlFor={id}>Drive</label>
			<select id={id} value={value} onChange={(e) => onChange(e.target.value)}>
				{(places ?? []).map((p) => (
					<option key={p.id} value={p.id}>
						{placeLabel(p)}
					</option>
				))}
			</select>
			{note && <p className="muted drive-note">{note}</p>}
		</div>
	)
}
