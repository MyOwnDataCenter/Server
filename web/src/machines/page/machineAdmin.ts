import {useQuery, useQueryClient} from '@tanstack/react-query'

import {mutate, query} from '../../api'
import {useUser} from '../../data'
import {linkSpeedSave, placeSave, type LinkSpeeds} from '../../home/adminSave'
import type {Place} from '../../home/places'
import {isOwner} from '../../isOwner'
import {useToast} from '../../ui'

export function useMachineAdmin(machineId: string) {
	const qc = useQueryClient()
	const toast = useToast()
	const owner = isOwner(useUser().data)
	const places = useQuery({
		queryKey: ['home.places'],
		queryFn: () => query<Place[] | null>('home.places'),
		refetchInterval: 60_000,
	})
	const speeds = useQuery({
		queryKey: ['home.linkSpeeds'],
		queryFn: () => query<LinkSpeeds | null>('home.linkSpeeds'),
		enabled: owner,
		retry: false,
		refetchInterval: 60_000,
	})
	const row = (places.data ?? []).find((item) => item.machineId === machineId) ?? null
	const storedSpeed = speeds.data?.[machineId]
	return {
		place: {
			name: row?.name ?? '',
			lat: row?.lat == null ? '' : String(row.lat),
			lon: row?.lon == null ? '' : String(row.lon),
			onSave: (value: {name: string; lat: string; lon: string}) => {
				const fields = placeSave(value.name, value.lat, value.lon)
				if (!fields) return
				void mutate('home.setPlace', {machineId, ...fields})
					.then(() => {
						void qc.invalidateQueries({queryKey: ['home.places']})
						toast('Location saved')
					})
					.catch((error: Error) => toast(error.message, true))
			},
		},
		linkSpeed: {
			megabits: typeof storedSpeed === 'number' ? String(storedSpeed) : '',
			onSave: (text: string) => {
				const megabits = linkSpeedSave(text)
				if (megabits === undefined) return
				void mutate('home.setLinkSpeed', {machineId, megabits})
					.then(() => {
						void qc.invalidateQueries({queryKey: ['home.linkSpeeds']})
						toast(megabits == null ? 'Link speed cleared' : 'Link speed saved')
					})
					.catch((error: Error) => toast(error.message, true))
			},
		},
	}
}
